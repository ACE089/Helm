import { Fragment, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  useApp,
  notifyWorkspaceFileScrollChanged,
  registerFileViewerSnapshot,
  type FileRevealRequest,
  type TabState,
} from "../app-store";
import { bridge } from "../bridge";
import type { GitBlameRange, WorkspaceFileContent, WorkspaceFileEntry } from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import type { PersistedOpenFileTab } from "../persistence";
import { startColumnDrag } from "./column-drag";
import { isImeComposing, useImeGuard, type ImeKeyEventLike } from "./ime";
import {
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFile,
  IconFolder,
  IconFolderTree,
  IconGitGraph,
  IconImage,
  IconMaximize,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconVideo,
  IconWrapText,
  IconX,
} from "./Icons";
import { TabStrip, type StripTab } from "./TabStrip";
import {
  blameCellBackground,
  buildBlameLineMap,
  buildFileTabLabels,
  formatBlameDateTime,
  type BlameLineEntry,
} from "./file-blame";
import { Markdown } from "./Markdown";
import {
  activeRightPaneFlags,
  clearOwnedFindHighlights,
  getLastPointerFindScope,
  paintOwnedFindHighlights,
  resolveFindTarget,
} from "./MessageList";
import {
  MediaLightbox,
  resolveRevealTarget,
  useResolvedMediaSrc,
  type MediaPreviewItem,
} from "./MediaPreview";
import {
  buildSvgDataUrl,
  getBinaryMediaKind,
  getTextPreviewKind,
  isTsvFile,
  parseDelimitedTable,
  withCacheStamp,
} from "./file-preview";
import { FilePicker } from "./FilePicker";
import { SymbolMatchesPicker } from "./SymbolMatchesPicker";
import {
  clearJavaLookups,
  findMatches,
  textRangeInElement,
} from "./file-navigation";
import { takeFile } from "./file-preload";
import { isExternalFilePath, stripExternalFilePrefix } from "./file-path-resolver";
import { matchShortcut } from "./shortcuts";
import {
  highlightCodeLines,
  highlightContainerClass,
  resolveHighlightLanguage,
} from "./syntax-highlight";
import { useCodeNavigation } from "./use-code-navigation";
import { msg, useUiLanguage } from "../locale";

export interface HighlightRange {
  start: number;
  end: number;
  seq: number;
  flash?: boolean;
}

export interface FilesPaneProps {
  tab: TabState;
  workbenchTabId: string;
  fileTabs?: PersistedOpenFileTab[];
  fileRevealRequest?: FileRevealRequest | null;
  active: boolean;
  fullscreen: boolean;
  onRequestFullscreen?: () => void;
}

export type FileSortOrder = "asc" | "desc";

export type VisibleTreeNode =
  | {
      kind: "entry";
      entry: WorkspaceFileEntry;
      depth: number;
      isExpanded: boolean;
      isLoading: boolean;
    }
  | {
      kind: "empty";
      parentPath: string;
      depth: number;
    };

const WIDE_BREAKPOINT = 680;
const DEFAULT_TREE_WIDTH = 260;
const MIN_TREE_WIDTH = 180;
const SEARCH_DEBOUNCE_MS = 180;
const FILE_POLL_INTERVAL_MS = 1000;
const MAX_PAINTED_FIND_RANGES = 800;
const CONTEXT_MENU_WIDTH = 176;
const CONTEXT_MENU_ITEM_HEIGHT = 32;
const CONTEXT_MENU_MARGIN = 8;
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback if Clipboard API rejects.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function compareNames(a: string, b: string, sortOrder: FileSortOrder): number {
  const dir = sortOrder === "asc" ? 1 : -1;
  const cmp = a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  if (cmp !== 0) return cmp * dir;
  if (a === b) return 0;
  return (a < b ? -1 : 1) * dir;
}

/** Sort directory entries with directories grouped first and names ordered by `sortOrder`. */
export function sortWorkspaceEntries(
  entries: WorkspaceFileEntry[],
  sortOrder: FileSortOrder,
): WorkspaceFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return compareNames(a.name, b.name, sortOrder);
  });
}

/** Sort flat search results with directories first and relative paths ordered by `sortOrder`. */
export function sortSearchEntries(
  entries: WorkspaceFileEntry[],
  sortOrder: FileSortOrder,
): WorkspaceFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return compareNames(a.path, b.path, sortOrder);
  });
}

/** Flatten cached directory listings into visible tree rows according to expanded folders and sort order. */
export function buildVisibleTreeNodes(
  dirEntries: Record<string, WorkspaceFileEntry[]>,
  expandedDirs: Record<string, boolean>,
  loadingDirs: Record<string, boolean>,
  sortOrder: FileSortOrder,
): VisibleTreeNode[] {
  const nodes: VisibleTreeNode[] = [];
  const visited = new Set<string>();

  const walk = (parentPath: string, depth: number) => {
    if (visited.has(parentPath)) return;
    visited.add(parentPath);

    const children = dirEntries[parentPath];
    if (!children) return;

    const sorted = sortWorkspaceEntries(children, sortOrder);
    for (const entry of sorted) {
      const isExpanded = entry.isDir && expandedDirs[entry.path] === true;
      const isLoading = entry.isDir && loadingDirs[entry.path] === true;
      nodes.push({
        kind: "entry",
        entry,
        depth,
        isExpanded,
        isLoading,
      });

      if (entry.isDir && isExpanded) {
        const subChildren = dirEntries[entry.path];
        if (subChildren) {
          if (subChildren.length === 0 && !isLoading) {
            nodes.push({ kind: "empty", parentPath: entry.path, depth: depth + 1 });
          } else {
            walk(entry.path, depth + 1);
          }
        }
      }
    }
  };

  walk("", 0);
  return nodes;
}

export interface DirLoadingTracker {
  gen: number;
  seq: number;
  activeTokens: Map<string, number>;
}

/** Create a generation-scoped directory loading tracker for the file tree. */
export function createDirLoadingTracker(initialGen = 0): DirLoadingTracker {
  return { gen: initialGen, seq: 0, activeTokens: new Map() };
}

/** Advance the tracker generation and discard all superseded in-flight tokens. */
export function resetDirLoadingTracker(tracker: DirLoadingTracker, nextGen: number): void {
  tracker.gen = nextGen;
  tracker.activeTokens.clear();
}

/** Register a directory load for `gen`, returning null if `gen` is already stale. */
export function beginDirLoad(
  tracker: DirLoadingTracker,
  relDir: string,
  gen: number,
): number | null {
  if (tracker.gen !== gen) return null;
  const token = ++tracker.seq;
  tracker.activeTokens.set(relDir, token);
  return token;
}

/** Complete a directory load, returning true only if it is still the latest load for `relDir`. */
export function finishDirLoad(
  tracker: DirLoadingTracker,
  relDir: string,
  token: number,
): boolean {
  if (tracker.activeTokens.get(relDir) !== token) return false;
  tracker.activeTokens.delete(relDir);
  return true;
}

/** Return ancestor relative directory paths for a workspace-relative path (e.g. "a/b/c.ts" -> ["a", "a/b"]). */
export function ancestorDirPaths(relPath: string): string[] {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return [];
  const parts = normalized.split("/").filter(Boolean);
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

/** Return true if any segment of `relPath` starts with a dot. */
export function hasHiddenSegment(relPath: string): boolean {
  return relPath
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => segment.startsWith("."));
}

/** Format byte counts as human-readable B / KB / MB strings. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Split file text into display lines, ignoring a single trailing newline. */
export function splitCodeLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n");
}

/** Return true if a file should offer rendered Markdown preview. */
export function isMarkdownFile(
  file: Pick<WorkspaceFileContent, "name" | "path" | "language">,
): boolean {
  if (file.language?.toLowerCase() === "markdown") return true;
  return /\.(md|mdx|markdown)$/i.test(file.name || file.path);
}

/** Determine whether opening a previewable file should default to preview mode (source mode on line jumps). */
export function defaultPreviewModeForReveal(opts?: {
  line?: number;
  fromHistory?: boolean;
  restoreSelectionText?: string;
  restoreSelectionStartLine?: number;
}): boolean {
  if (opts?.line !== undefined && opts.line > 0) return false;
  if (
    opts?.fromHistory &&
    (opts.restoreSelectionText || opts.restoreSelectionStartLine !== undefined)
  ) {
    return false;
  }
  return true;
}

/** Split a workspace-relative path into directory breadcrumb segments and file name. */
export function splitBreadcrumbs(relPath: string): { dirs: string[]; fileName: string } {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return { dirs: [], fileName: "" };
  return {
    dirs: parts.slice(0, -1),
    fileName: parts[parts.length - 1],
  };
}

/** Join a workspace root path and a relative path into a clean absolute path. */
export function joinAbsoluteWorkspacePath(cwd: string, relPath: string): string {
  const base = cwd.length > 1 ? cwd.replace(/\/+$/, "") : cwd;
  const rel = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!rel) return base;
  return base === "/" ? `/${rel}` : `${base}/${rel}`;
}

/** Clamp a floating context menu's coordinates inside the viewport. */
export function clampContextMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } {
  const maxLeft = Math.max(CONTEXT_MENU_MARGIN, viewportWidth - menuWidth - CONTEXT_MENU_MARGIN);
  const maxTop = Math.max(CONTEXT_MENU_MARGIN, viewportHeight - menuHeight - CONTEXT_MENU_MARGIN);
  return {
    left: Math.max(CONTEXT_MENU_MARGIN, Math.min(x, maxLeft)),
    top: Math.max(CONTEXT_MENU_MARGIN, Math.min(y, maxTop)),
  };
}

/** Return true if two loaded file payloads represent the exact same content. */
export function isSameFileContent(
  a: WorkspaceFileContent | null,
  b: WorkspaceFileContent | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.path === b.path &&
    a.name === b.name &&
    a.size === b.size &&
    a.isBinary === b.isBinary &&
    a.isImage === b.isImage &&
    a.truncated === b.truncated &&
    a.content === b.content &&
    a.mediaType === b.mediaType &&
    a.imageData === b.imageData &&
    (a.mediaUrl ?? null) === (b.mediaUrl ?? null) &&
    (a.previewUrl ?? null) === (b.previewUrl ?? null) &&
    (a.absPath ?? null) === (b.absPath ?? null) &&
    a.language === b.language &&
    (a.stamp ?? null) === (b.stamp ?? null)
  );
}

function isImageFileName(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif|heic)$/i.test(name);
}

function isVideoFileName(name: string): boolean {
  return /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(name);
}

function IconMusic({ size = 14, className }: { size?: number; className?: string }) {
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
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </svg>
  );
}

function IconEye({ size = 14, className }: { size?: number; className?: string }) {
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
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function IconEyeOff({ size = 14, className }: { size?: number; className?: string }) {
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
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

function IconCollapseAll({ size = 14, className }: { size?: number; className?: string }) {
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
      <path d="m7 20 5-5 5 5" />
      <path d="m7 4 5 5 5-5" />
    </svg>
  );
}

function IconFolderOpen({ size = 14, className }: { size?: number; className?: string }) {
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
      <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

function IconLocate({ size = 14, className }: { size?: number; className?: string }) {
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
      <circle cx="12" cy="12" r="7" />
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
      <path d="M12 2v3" />
      <path d="M12 19v3" />
      <path d="M2 12h3" />
      <path d="M19 12h3" />
    </svg>
  );
}

function fileIconColorClass(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot + 1) : "";
  switch (ext) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return "text-blue/80";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "text-warn/85";
    case "java":
    case "kt":
    case "kts":
    case "rs":
    case "swift":
      return "text-[#d97757]";
    case "go":
    case "css":
    case "scss":
    case "less":
      return "text-[#0891b2]";
    case "py":
    case "sh":
    case "bash":
    case "zsh":
    case "vue":
      return "text-ok/85";
    case "json":
    case "yaml":
    case "yml":
    case "toml":
    case "xml":
    case "properties":
    case "ini":
      return "text-[#9e880d]";
    case "md":
    case "mdx":
      return "text-[#7c3aed]/80";
    case "html":
    case "htm":
      return "text-[#e34f26]/85";
    case "csv":
    case "tsv":
      return "text-ok/85";
    case "pdf":
      return "text-danger/80";
    default:
      return "text-muted";
  }
}

function FileEntryIcon({ entry, expanded }: { entry: WorkspaceFileEntry; expanded?: boolean }) {
  if (entry.isDir) {
    return expanded ? (
      <IconFolderOpen size={14} className="shrink-0 text-blue/85" />
    ) : (
      <IconFolder size={14} className="shrink-0 text-muted" />
    );
  }
  if (isImageFileName(entry.name)) {
    return <IconImage size={14} className="shrink-0 text-ok/80" />;
  }
  if (isVideoFileName(entry.name)) {
    return <IconVideo size={14} className="shrink-0 text-[#7c3aed]/80" />;
  }
  return <IconFile size={14} className={`shrink-0 ${fileIconColorClass(entry.name)}`} />;
}

export interface FileTreePanelProps {
  cwd: string;
  isWide: boolean;
  treeWidth: number;
  sortOrder: FileSortOrder;
  showHidden: boolean;
  searchQuery: string;
  isSearching: boolean;
  searchLoading: boolean;
  searchError: string | null;
  searchResults: WorkspaceFileEntry[];
  rootLoading: boolean;
  treeError: string | null;
  nodes: VisibleTreeNode[];
  expandedCount: number;
  selectedPath: string | null;
  activeFilePath?: string | null;
  refreshing: boolean;
  onToggleSort: () => void;
  onToggleHidden: () => void;
  onCollapseAll: () => void;
  onLocateSelected?: () => void;
  onRefresh: () => void;
  treeScrollSeq?: number;
  onSearchChange: (value: string) => void;
  onSearchClear: () => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  isImeEvent?: (event: ImeKeyEventLike) => boolean;
  onSelectEntry: (entry: WorkspaceFileEntry) => void;
  onOpenEntryInTab?: (entry: WorkspaceFileEntry) => void;
  onRevealInFinder?: (entry: WorkspaceFileEntry) => void;
  onCopyEntryPath?: (entry: WorkspaceFileEntry, kind: "relative" | "absolute") => void;
  onStartResize?: (event: { clientX: number; preventDefault(): void }) => void;
  onResetTreeWidth?: () => void;
}

export function FileTreePanel({
  cwd,
  isWide,
  treeWidth,
  sortOrder,
  showHidden,
  searchQuery,
  isSearching,
  searchLoading,
  searchError,
  searchResults,
  rootLoading,
  treeError,
  nodes,
  expandedCount,
  selectedPath,
  activeFilePath,
  refreshing,
  onToggleSort,
  onToggleHidden,
  onCollapseAll,
  onLocateSelected,
  onRefresh,
  treeScrollSeq,
  onSearchChange,
  onSearchClear,
  onCompositionStart,
  onCompositionEnd,
  isImeEvent,
  onSelectEntry,
  onOpenEntryInTab,
  onRevealInFinder,
  onCopyEntryPath,
  onStartResize,
  onResetTreeWidth,
}: FileTreePanelProps) {
  const sortedSearchResults = useMemo(
    () => sortSearchEntries(searchResults, sortOrder),
    [searchResults, sortOrder],
  );
  const treeContainerRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{
    entry: WorkspaceFileEntry;
    left: number;
    top: number;
  } | null>(null);

  const hasContextMenuActions = Boolean(onRevealInFinder || onCopyEntryPath || onOpenEntryInTab);

  const openContextMenu = useCallback(
    (event: ReactMouseEvent, entry: WorkspaceFileEntry) => {
      if (!hasContextMenuActions) return;
      event.preventDefault();
      event.stopPropagation();
      const itemCount =
        (onRevealInFinder ? 1 : 0) +
        (!entry.isDir && onOpenEntryInTab ? 1 : 0) +
        (onCopyEntryPath ? 2 : 0);
      if (itemCount === 0) return;
      const menuHeight = itemCount * CONTEXT_MENU_ITEM_HEIGHT + 12;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      const pos = clampContextMenuPosition(
        event.clientX,
        event.clientY,
        CONTEXT_MENU_WIDTH,
        menuHeight,
        vw,
        vh,
      );
      setContextMenu({ entry, ...pos });
    },
    [hasContextMenuActions, onCopyEntryPath, onOpenEntryInTab, onRevealInFinder],
  );

  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (contextMenuRef.current?.contains(event.target as Node)) return;
      setContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    const onClose = () => setContextMenu(null);
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    const treeEl = treeContainerRef.current;
    treeEl?.addEventListener("scroll", onClose, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
      treeEl?.removeEventListener("scroll", onClose);
    };
  }, [contextMenu]);

  const lastTreeScroll = useRef(0);
  useLayoutEffect(() => {
    if (!treeScrollSeq || lastTreeScroll.current === treeScrollSeq || !selectedPath || isSearching) return;
    const container = treeContainerRef.current;
    if (!container) return;
    const target = Array.from(container.querySelectorAll<HTMLElement>("[data-tree-path]")).find(
      (el) => el.dataset.treePath === selectedPath,
    );
    if (!target) return;
    lastTreeScroll.current = treeScrollSeq;
    target.scrollIntoView({ block: "center", behavior: "instant", inline: "nearest" });
  }, [treeScrollSeq, selectedPath, isSearching, nodes]);

  return (
    <div
      style={isWide ? { width: treeWidth } : undefined}
      className={`relative flex min-h-0 flex-col bg-canvas ${
        isWide ? "shrink-0 border-r border-line" : "flex-1"
      }`}
    >
      {isWide && onStartResize && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={msg("调整文件树宽度")}
          onMouseDown={onStartResize}
          onDoubleClick={onResetTreeWidth}
          className="group absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize"
        >
          <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-blue/60" />
        </div>
      )}

      {/* Header + Toolbar */}
      <div className="shrink-0 border-b border-line bg-canvas px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onToggleSort}
            title={
              sortOrder === "asc"
                ? msg("按名称升序（A-Z），点击切换降序")
                : msg("按名称降序（Z-A），点击切换升序")
            }
            aria-label={msg("切换文件排序")}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-sm font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <span>{msg("名称")}</span>
            <IconChevronDown
              size={12}
              className={`transition-transform ${sortOrder === "desc" ? "rotate-180" : ""}`}
            />
          </button>

          <div className="flex shrink-0 items-center gap-0.5">
            {(activeFilePath ?? selectedPath) && onLocateSelected && (
              <button
                type="button"
                onClick={onLocateSelected}
                title={msg("在目录树中定位当前文件")}
                aria-label={msg("定位当前文件")}
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconLocate size={13.5} />
              </button>
            )}
            <button
              type="button"
              onClick={onToggleHidden}
              aria-pressed={showHidden}
              title={showHidden ? msg("隐藏点文件") : msg("显示隐藏文件")}
              aria-label={showHidden ? msg("隐藏点文件") : msg("显示隐藏文件")}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
                showHidden ? "bg-active text-ink" : "text-muted"
              }`}
            >
              {showHidden ? <IconEye size={13.5} /> : <IconEyeOff size={13.5} />}
            </button>
            <button
              type="button"
              onClick={onCollapseAll}
              disabled={isSearching || expandedCount === 0}
              title={msg("全部折叠")}
              aria-label={msg("全部折叠")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconCollapseAll size={13.5} />
            </button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={!cwd || refreshing}
              title={msg("刷新目录与当前文件")}
              aria-label={msg("刷新")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconRefresh size={13} className={refreshing ? "animate-spin" : ""} />
            </button>
          </div>
        </div>

        {/* Search Input */}
        <div className="relative mt-2">
          <IconSearch
            size={12.5}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle"
          />
          <input
            autoCorrect="off"
            autoCapitalize="off"
            type="text"
            spellCheck={false}
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            onKeyDown={(e) => {
              if (isImeComposing(e) || isImeEvent?.(e)) return;
              if (e.key === "Escape" && searchQuery) {
                e.preventDefault();
                onSearchClear();
              } else if (e.key === "Enter" && isSearching && sortedSearchResults[0]) {
                e.preventDefault();
                const first = sortedSearchResults[0];
                if (!first.isDir && onOpenEntryInTab) {
                  onOpenEntryInTab(first);
                } else {
                  onSelectEntry(first);
                }
              }
            }}
            placeholder={msg("搜索文件")}
            aria-label={msg("搜索文件")}
            className="h-7 w-full rounded-md border border-line-default bg-surface-2 pl-7 pr-6 text-ui-sm text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={onSearchClear}
              title={msg("清空搜索")}
              aria-label={msg("清空搜索")}
              className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
            >
              <IconX size={11} />
            </button>
          )}
        </div>
      </div>

      {/* Tree / Search Results Body */}
      <div ref={treeContainerRef} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {!cwd ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1.5 px-4 text-center">
            <IconFolder size={20} className="text-subtle" />
            <span className="text-[12.5px] text-muted">{msg("请先选择工作区文件夹")}</span>
          </div>
        ) : isSearching ? (
          searchLoading ? (
            <div className="flex h-32 items-center justify-center gap-2 text-[12px] text-muted">
              <span className="spinner !h-3.5 !w-3.5" />
              <span>{msg("正在搜索文件…")}</span>
            </div>
          ) : searchError ? (
            <div className="m-1 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-[12px] text-danger">
              <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{msg("搜索失败：{error}", { error: searchError })}</span>
            </div>
          ) : sortedSearchResults.length === 0 ? (
            <div className="flex h-36 flex-col items-center justify-center gap-1.5 px-4 text-center text-[12px] text-muted">
              <IconSearch size={18} className="text-subtle" />
              <span>{msg("未找到匹配的文件")}</span>
            </div>
          ) : (
            <div role="listbox" aria-label={msg("文件搜索结果")} className="flex flex-col gap-0.5">
              {sortedSearchResults.map((entry) => {
                const selected = !entry.isDir && selectedPath === entry.path;
                const formatted = formatDisplayPath(entry.path);
                const sizeLabel = entry.isDir ? "" : formatFileSize(entry.size);
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    title={entry.isDir ? entry.path : msg("{path}（双击在新标签打开）", { path: entry.path })}
                    onClick={(event) => {
                      const mod = IS_MAC ? event.metaKey : event.ctrlKey;
                      if (!entry.isDir && mod && onOpenEntryInTab) {
                        onOpenEntryInTab(entry);
                      } else {
                        onSelectEntry(entry);
                      }
                    }}
                    onDoubleClick={
                      entry.isDir || !onOpenEntryInTab
                        ? undefined
                        : () => onOpenEntryInTab(entry)
                    }
                    onKeyDown={(event) => {
                      if (!entry.isDir && onOpenEntryInTab && event.key === "Enter" && !isImeComposing(event)) {
                        event.preventDefault();
                        onOpenEntryInTab(entry);
                      }
                    }}
                    onContextMenu={(event) => openContextMenu(event, entry)}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                      selected
                        ? "bg-active text-ink-strong"
                        : contextMenu?.entry.path === entry.path
                          ? "bg-hover text-ink"
                          : "text-ink hover:bg-hover"
                    } ${entry.isHidden ? "opacity-75" : ""}`}
                  >
                    <FileEntryIcon entry={entry} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-ui font-medium text-ink">
                        {formatted.fileName}
                      </div>
                      {formatted.compactDir && (
                        <div
                          className="truncate font-mono text-code-sm text-subtle"
                          title={formatted.fullDir}
                        >
                          {formatted.compactDir}
                        </div>
                      )}
                    </div>
                    {sizeLabel && (
                      <span className="shrink-0 text-code-sm text-subtle">
                        {sizeLabel}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )
        ) : treeError ? (
          <div className="m-1 flex flex-col gap-2 rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-[12px] text-danger">
            <div className="flex items-start gap-2">
              <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{msg("读取目录失败：{error}", { error: treeError })}</span>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              className="self-start rounded-md px-2 py-1 text-[11px] font-medium text-danger transition-colors hover:bg-danger/15"
            >
              {msg("重试")}
            </button>
          </div>
        ) : rootLoading && nodes.length === 0 ? (
          <div className="flex h-32 items-center justify-center gap-2 text-[12px] text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>{msg("正在加载工作区文件…")}</span>
          </div>
        ) : nodes.length === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1.5 px-4 text-center text-[12px] text-muted">
            <IconFolder size={20} className="text-subtle" />
            <span>{msg("当前目录为空")}</span>
          </div>
        ) : (
          <div role="tree" aria-label={msg("工作区文件树")} className="flex flex-col gap-0.5">
            {nodes.map((node) => {
              if (node.kind === "empty") {
                return (
                  <div
                    key={`empty:${node.parentPath}`}
                    style={{ paddingLeft: `${8 + node.depth * 14 + 20}px` }}
                    className="py-1 text-[11.5px] italic text-subtle"
                  >
                    {msg("空文件夹")}
                  </div>
                );
              }

              const { entry, depth, isExpanded, isLoading } = node;
              const selected = !entry.isDir && selectedPath === entry.path;

              return (
                <button
                  key={entry.path}
                  type="button"
                  role="treeitem"
                  data-tree-path={entry.path}
                  aria-level={depth + 1}
                  aria-expanded={entry.isDir ? isExpanded : undefined}
                  aria-selected={selected}
                  title={entry.isDir ? entry.path : msg("{path}（双击在新标签打开）", { path: entry.path })}
                  onClick={(event) => {
                    const mod = IS_MAC ? event.metaKey : event.ctrlKey;
                    if (!entry.isDir && mod && onOpenEntryInTab) {
                      onOpenEntryInTab(entry);
                    } else {
                      onSelectEntry(entry);
                    }
                  }}
                  onDoubleClick={
                    entry.isDir || !onOpenEntryInTab
                      ? undefined
                      : () => onOpenEntryInTab(entry)
                  }
                  onKeyDown={(event) => {
                    if (!entry.isDir && onOpenEntryInTab && event.key === "Enter" && !isImeComposing(event)) {
                      event.preventDefault();
                      onOpenEntryInTab(entry);
                    }
                  }}
                  onContextMenu={(event) => openContextMenu(event, entry)}
                  style={{ paddingLeft: `${8 + depth * 14}px` }}
                  className={`flex w-full items-center gap-1.5 rounded-md pr-2 py-1 text-left transition-colors ${
                    selected
                      ? "bg-active text-ink-strong"
                      : contextMenu?.entry.path === entry.path
                        ? "bg-hover text-ink"
                        : "text-ink hover:bg-hover"
                  } ${entry.isHidden ? "opacity-75" : ""}`}
                >
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">
                    {entry.isDir ? (
                      isLoading ? (
                        <span className="spinner !h-2.5 !w-2.5" />
                      ) : isExpanded ? (
                        <IconChevronDown size={12} />
                      ) : (
                        <IconChevronRight size={12} />
                      )
                    ) : null}
                  </span>
                  <FileEntryIcon entry={entry} expanded={isExpanded} />
                  <span className="min-w-0 flex-1 truncate text-ui">
                    {entry.name}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {contextMenu && (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label={msg("文件操作菜单")}
          style={{ top: contextMenu.top, left: contextMenu.left }}
          className="popover-panel fixed z-50 flex w-[176px] flex-col gap-0.5 p-1"
          onContextMenu={(event) => event.preventDefault()}
        >
          {onRevealInFinder && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = contextMenu.entry;
                setContextMenu(null);
                onRevealInFinder(target);
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              <IconFolderOpen size={13.5} className="text-muted" />
              <span>{msg("在 Finder 中打开")}</span>
            </button>
          )}
          {!contextMenu.entry.isDir && onOpenEntryInTab && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = contextMenu.entry;
                setContextMenu(null);
                onOpenEntryInTab(target);
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              <IconPlus size={13.5} className="text-muted" />
              <span>{msg("在新标签打开")}</span>
            </button>
          )}
          {onCopyEntryPath && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  onCopyEntryPath(target, "relative");
                }}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
              >
                <IconCopy size={13.5} className="text-muted" />
                <span>{msg("复制相对路径")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = contextMenu.entry;
                  setContextMenu(null);
                  onCopyEntryPath(target, "absolute");
                }}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
              >
                <IconCopy size={13.5} className="text-muted" />
                <span>{msg("复制绝对路径")}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface FileViewerPanelProps {
  selectedPath: string | null;
  fileContent: WorkspaceFileContent | null;
  loading: boolean;
  error: string | null;
  wrapLines: boolean;
  markdownPreview: boolean;
  previewMode?: boolean;
  copiedPath: boolean;
  highlightLines?: HighlightRange | null;
  treeVisible?: boolean;
  cwd?: string;
  tabId?: string;
  rightTabId?: string;
  pendingHistoryRestore?: {
    path: string;
    scrollTop?: number;
    selectionStartLine?: number;
    selectionEndLine?: number;
    selectionText?: string;
    seq: number;
  } | null;
  onHistoryRestoreApplied?: (seq: number) => void;
  active?: boolean;
  onToggleTree?: () => void;
  onOpenFullscreen?: () => void;
  onToggleWrap: () => void;
  onToggleMarkdownPreview: (preview: boolean) => void;
  onTogglePreview?: (preview: boolean) => void;
  onCopyPath: () => void;
  onRevealInFinder?: () => void;
  onSelectLine?: (line: number) => void;
  onJumpToLine?: (line: number) => void;
  onRetry?: () => void;
  blameOpen?: boolean;
  blameLoading?: boolean;
  blameRanges?: GitBlameRange[] | null;
  canBlame?: boolean;
  onToggleBlame?: () => void;
  onRefreshBlame?: () => void;
}

export function FileViewerPanel({
  selectedPath,
  fileContent,
  loading,
  error,
  wrapLines,
  markdownPreview,
  previewMode,
  copiedPath,
  highlightLines,
  treeVisible,
  cwd,
  tabId,
  rightTabId,
  pendingHistoryRestore,
  onHistoryRestoreApplied,
  active = true,
  onToggleTree,
  onOpenFullscreen,
  onToggleWrap,
  onToggleMarkdownPreview,
  onTogglePreview,
  onCopyPath,
  onRevealInFinder,
  onSelectLine,
  onJumpToLine,
  onRetry,
  blameOpen = false,
  blameLoading = false,
  blameRanges = null,
  canBlame = false,
  onToggleBlame,
  onRefreshBlame,
}: FileViewerPanelProps) {
  const effectivePreviewMode = previewMode ?? markdownPreview;
  const handleTogglePreview = onTogglePreview ?? onToggleMarkdownPreview;
  const uiLang = useUiLanguage();
  const codeContainerRef = useRef<HTMLDivElement>(null);
  const codeSelectionRef = useRef<HTMLDivElement | HTMLPreElement | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const codeContextMenuRef = useRef<HTMLDivElement>(null);
  const blamePopoverRef = useRef<HTMLDivElement>(null);
  const findImeGuard = useImeGuard();
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [hoveredBlameHash, setHoveredBlameHash] = useState<string | null>(null);
  const [blamePopover, setBlamePopover] = useState<{
    entry: BlameLineEntry;
    lineNumber: number;
    left: number;
    top: number;
  } | null>(null);
  const [codeContextMenu, setCodeContextMenu] = useState<{
    left: number;
    top: number;
    blameEntry: BlameLineEntry | null;
    selection: string;
  } | null>(null);
  const deferredFindQuery = useDeferredValue(findQuery);
  const rawDisplayPath = fileContent?.path ?? selectedPath ?? "";
  const isExternal = isExternalFilePath(rawDisplayPath);
  const displayPath = isExternal ? stripExternalFilePrefix(rawDisplayPath) : rawDisplayPath;
  const breadcrumbs = useMemo(() => splitBreadcrumbs(displayPath), [displayPath]);
  const previewKind = fileContent ? getTextPreviewKind(fileContent) : null;
  const isTextPreviewActive = Boolean(previewKind && effectivePreviewMode);
  const binaryMediaKind = fileContent ? getBinaryMediaKind(fileContent) : null;
  const stampedMediaUrl = useMemo(
    () => withCacheStamp(fileContent?.mediaUrl, fileContent?.stamp),
    [fileContent?.mediaUrl, fileContent?.stamp],
  );
  const stampedPreviewUrl = useMemo(
    () => withCacheStamp(fileContent?.previewUrl, fileContent?.stamp),
    [fileContent?.previewUrl, fileContent?.stamp],
  );
  const fallbackImageDataUrl =
    fileContent?.isImage && fileContent.imageData && fileContent.mediaType
      ? `data:${fileContent.mediaType};base64,${fileContent.imageData}`
      : null;
  const { url: resolvedImageUrl, loading: imageResolving } = useResolvedMediaSrc(
    fileContent?.isImage ? (stampedMediaUrl ?? undefined) : undefined,
    fileContent?.isImage && !stampedMediaUrl && !fallbackImageDataUrl
      ? (fileContent.absPath ?? (isExternal ? rawDisplayPath : undefined))
      : undefined,
    fallbackImageDataUrl,
  );
  const hasRasterImage = Boolean(
    fileContent &&
      fileContent.isImage &&
      fileContent.mediaType &&
      (fileContent.mediaUrl || fileContent.imageData || fileContent.absPath || resolvedImageUrl),
  );
  const svgPreviewSrc = useMemo(() => {
    if (!fileContent || previewKind !== "svg") return null;
    if (fileContent.truncated && stampedMediaUrl) return stampedMediaUrl;
    return buildSvgDataUrl(fileContent.content) ?? stampedMediaUrl;
  }, [fileContent, previewKind, stampedMediaUrl]);
  const parsedCsv = useMemo(() => {
    if (!fileContent || previewKind !== "csv" || !isTextPreviewActive || fileContent.content === null) {
      return null;
    }
    return parseDelimitedTable(
      fileContent.content,
      isTsvFile(fileContent) ? "\t" : ",",
      undefined,
      fileContent.truncated,
    );
  }, [fileContent, isTextPreviewActive, previewKind]);
  const [useFallbackDataUrl, setUseFallbackDataUrl] = useState(false);
  const activeImageSrc =
    useFallbackDataUrl && fallbackImageDataUrl ? fallbackImageDataUrl : resolvedImageUrl;
  const [imageError, setImageError] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(
    Boolean(activeImageSrc && activeImageSrc.startsWith("data:")),
  );
  const [imageDims, setImageDims] = useState<{ w: number; h: number } | null>(null);
  const [svgError, setSvgError] = useState(false);
  const [svgDims, setSvgDims] = useState<{ w: number; h: number } | null>(null);
  const [mediaError, setMediaError] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const viewerImgRef = useRef<HTMLImageElement>(null);
  const svgImgRef = useRef<HTMLImageElement>(null);
  const imageTriggerRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    setUseFallbackDataUrl(false);
    setImageError(false);
    setSvgError(false);
    setMediaError(false);
    setLightboxOpen(false);
  }, [fileContent?.path, stampedMediaUrl, fallbackImageDataUrl, svgPreviewSrc]);

  useLayoutEffect(() => {
    const img = viewerImgRef.current;
    if (hasRasterImage && img && activeImageSrc && img.complete && img.naturalWidth > 0) {
      setImageLoaded(true);
      setImageDims({ w: img.naturalWidth, h: img.naturalHeight });
    } else {
      setImageLoaded(Boolean(activeImageSrc && activeImageSrc.startsWith("data:")));
      setImageDims(null);
    }
  }, [hasRasterImage, activeImageSrc]);

  useLayoutEffect(() => {
    const img = svgImgRef.current;
    if (
      previewKind === "svg" &&
      isTextPreviewActive &&
      img &&
      svgPreviewSrc &&
      img.complete &&
      img.naturalWidth > 0
    ) {
      setSvgDims({ w: img.naturalWidth, h: img.naturalHeight });
    } else {
      setSvgDims(null);
    }
  }, [isTextPreviewActive, previewKind, svgPreviewSrc]);

  const lightboxItems = useMemo<MediaPreviewItem[]>(() => {
    if (!fileContent) return [];
    if (hasRasterImage) {
      return [
        {
          id: fileContent.path,
          kind: "image",
          label: fileContent.name,
          name: fileContent.name,
          path: fileContent.absPath ?? fileContent.path,
          size: fileContent.size,
          mediaType: fileContent.mediaType ?? undefined,
          data: fileContent.imageData ?? undefined,
          previewUrl: activeImageSrc ?? undefined,
        },
      ];
    }
    if (previewKind === "svg" && svgPreviewSrc) {
      return [
        {
          id: fileContent.path,
          kind: "image",
          label: fileContent.name,
          name: fileContent.name,
          path: fileContent.absPath ?? fileContent.path,
          size: fileContent.size,
          mediaType: "image/svg+xml",
          previewUrl: svgPreviewSrc,
        },
      ];
    }
    return [];
  }, [activeImageSrc, fileContent, hasRasterImage, previewKind, svgPreviewSrc]);

  const mediaActionPath = fileContent?.absPath ?? (isExternal ? rawDisplayPath : undefined);
  const mediaRevealTarget = resolveRevealTarget(mediaActionPath ?? fileContent?.path, cwd);
  const canRevealMedia = Boolean(onRevealInFinder || (mediaRevealTarget && bridge.revealInFinder));
  const canOpenMediaExternally = Boolean(mediaActionPath && bridge.openMediaFile);
  const usesCheckerboard = Boolean(
    fileContent?.mediaType &&
      [
        "image/png",
        "image/gif",
        "image/webp",
        "image/x-icon",
        "image/avif",
        "image/svg+xml",
      ].includes(fileContent.mediaType.toLowerCase()),
  );
  const codeLines = useMemo(() => {
    if (!fileContent || fileContent.content === null) return [];
    return splitCodeLines(fileContent.content);
  }, [fileContent]);

  const highlightedLines = useMemo(() => {
    if (!fileContent || codeLines.length === 0) return null;
    return highlightCodeLines(codeLines, {
      language: fileContent.language,
      filePath: fileContent.path,
    });
  }, [codeLines, fileContent]);

  const lastHighlight = useRef<HighlightRange | null>(null);
  const lastHistoryRestoreSeqRef = useRef(0);
  useLayoutEffect(() => {
    if (!highlightLines || !fileContent || fileContent.path !== selectedPath) return;
    if (lastHighlight.current === highlightLines) return;
    if (isTextPreviewActive) return;
    if (
      pendingHistoryRestore &&
      pendingHistoryRestore.path === fileContent.path &&
      pendingHistoryRestore.scrollTop !== undefined &&
      pendingHistoryRestore.seq !== lastHistoryRestoreSeqRef.current
    ) {
      lastHighlight.current = highlightLines;
      return;
    }
    const container = codeContainerRef.current;
    if (!container) return;
    const lineEl = container.querySelector<HTMLElement>(
      `[data-line-number="${highlightLines.start}"]`,
    );
    if (!lineEl) return;
    lastHighlight.current = highlightLines;
    lineEl.scrollIntoView({ block: "center", behavior: "instant", inline: "nearest" });
  }, [highlightLines, fileContent, selectedPath, isTextPreviewActive, pendingHistoryRestore]);

  useLayoutEffect(() => {
    if (!pendingHistoryRestore || !fileContent || loading) return;
    if (pendingHistoryRestore.seq === lastHistoryRestoreSeqRef.current) return;
    if (fileContent.path !== pendingHistoryRestore.path) return;
    if (isTextPreviewActive) return;
    const container = codeContainerRef.current;
    if (!container) return;
    lastHistoryRestoreSeqRef.current = pendingHistoryRestore.seq;
    if (pendingHistoryRestore.scrollTop !== undefined) {
      container.scrollTop = pendingHistoryRestore.scrollTop;
    }
    if (pendingHistoryRestore.selectionText) {
      try {
        const startLine = pendingHistoryRestore.selectionStartLine;
        const endLine = pendingHistoryRestore.selectionEndLine ?? startLine;
        if (startLine) {
          const startEl = container.querySelector<HTMLElement>(`[data-code-line="${startLine}"]`);
          const endEl = container.querySelector<HTMLElement>(`[data-code-line="${endLine}"]`);
          if (startEl && endEl) {
            const selection = window.getSelection();
            if (selection) {
              const range = document.createRange();
              if (startLine === endLine) {
                const lineText = startEl.textContent ?? "";
                const idx = lineText.indexOf(pendingHistoryRestore.selectionText);
                const subRange = idx >= 0
                  ? textRangeInElement(startEl, idx, idx + pendingHistoryRestore.selectionText.length)
                  : null;
                if (subRange) {
                  selection.removeAllRanges();
                  selection.addRange(subRange);
                }
              } else {
                range.setStart(startEl, 0);
                range.setEnd(endEl, endEl.childNodes.length);
                selection.removeAllRanges();
                selection.addRange(range);
              }
            }
          }
        }
      } catch {
        // Ignore selection restore errors if file contents changed on disk.
      }
    }
    onHistoryRestoreApplied?.(pendingHistoryRestore.seq);
  }, [fileContent, isTextPreviewActive, loading, onHistoryRestoreApplied, pendingHistoryRestore]);

  useEffect(() => {
    if (!rightTabId) return;
    return registerFileViewerSnapshot(rightTabId, () => {
      const path = fileContent?.path ?? selectedPath;
      if (!path) return null;
      const container = codeContainerRef.current;
      let selectionStartLine: number | undefined;
      let selectionEndLine: number | undefined;
      let selectionText: string | undefined;
      if (container && typeof window !== "undefined") {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0);
          const startEl =
            (range.startContainer instanceof Element
              ? range.startContainer
              : range.startContainer.parentElement
            )?.closest<HTMLElement>("[data-code-line]");
          const endEl =
            (range.endContainer instanceof Element
              ? range.endContainer
              : range.endContainer.parentElement
            )?.closest<HTMLElement>("[data-code-line]");
          if (startEl && container.contains(startEl)) {
            selectionStartLine = Number(startEl.dataset.codeLine);
            selectionEndLine = endEl && container.contains(endEl)
              ? Number(endEl.dataset.codeLine)
              : selectionStartLine;
            const text = selection.toString();
            if (text) selectionText = text;
          }
        }
      }
      return {
        path,
        ...(highlightLines ? { line: highlightLines.start, endLine: highlightLines.end } : {}),
        ...(container ? { scrollTop: container.scrollTop } : {}),
        ...(selectionStartLine !== undefined ? { selectionStartLine } : {}),
        ...(selectionEndLine !== undefined ? { selectionEndLine } : {}),
        ...(selectionText !== undefined ? { selectionText } : {}),
      };
    });
  }, [fileContent?.path, highlightLines, rightTabId, selectedPath]);

  const textPath = fileContent?.path ?? null;
  const language = fileContent ? resolveHighlightLanguage(fileContent.language, fileContent.path) : null;
  const canFind = Boolean(
    fileContent && fileContent.content !== null && !fileContent.isBinary && codeLines.length > 0,
  );
  const matches = useMemo(
    () => (findOpen && canFind ? findMatches(codeLines, deferredFindQuery) : findMatches([], "")),
    [canFind, codeLines, deferredFindQuery, findOpen],
  );
  const activeFindIndex = matches.count === 0 ? 0 : Math.min(findIndex, matches.count - 1);

  const resolveLineContext = useCallback(
    (lineEl: HTMLElement) => {
      const lineNumber = Number(lineEl.dataset.codeLine);
      const lineIndex = lineNumber - 1;
      const line = codeLines[lineIndex];
      if (line === undefined) return null;
      return { line, lines: codeLines, lineIndex, lineNumber };
    },
    [codeLines],
  );

  const {
    filePicker,
    setFilePicker,
    symbolPicker,
    setSymbolPicker,
    clearReferenceHover,
    handleCodeMouseMove,
    handleCodeMouseDown,
    handleCodeClick,
    chooseFileEntry,
    openSymbolMatch,
  } = useCodeNavigation({
    cwd,
    tabId,
    rightTabId,
    sourcePath: textPath,
    active,
    containerRef: codeContainerRef,
    lineSelector: "[data-code-line]",
    resolveLineContext,
    onJumpSameFileLine: onJumpToLine ?? onSelectLine,
  });

  const findPath = useRef(textPath);
  useEffect(() => {
    if (findPath.current === textPath) return;
    findPath.current = textPath;
    setFindOpen(false);
    setFindIndex(0);
  }, [textPath]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || !active || !canFind) return;
      const state = useApp.getState();
      if (matchShortcut(event, IS_MAC, state.settings.shortcuts)?.id !== "file-find") return;
      const hasModal = Boolean(document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]'));
      const flags = activeRightPaneFlags(tabId ?? state.activeTabId ?? undefined);
      const target = resolveFindTarget({
        activeElement: document.activeElement,
        selectionNode: typeof window !== "undefined" ? window.getSelection()?.anchorNode : null,
        lastPointerScope: getLastPointerFindScope(),
        settingsOpen: state.settingsOpen,
        tasksOpen: state.tasksOpen,
        hasModal,
        hasActiveTab: Boolean(state.activeTabId),
        ...flags,
      });
      if (target !== "files") return;
      const root = viewerRef.current;
      if (!root || root.getClientRects().length === 0 || root.closest("[inert]")) return;
      event.preventDefault();
      if (isTextPreviewActive) handleTogglePreview(false);
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, canFind, handleTogglePreview, isTextPreviewActive, tabId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || !active || !canFind || isTextPreviewActive) return;
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "a") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      const root = viewerRef.current;
      const codeContent = codeSelectionRef.current;
      if (!root || !codeContent || root.getClientRects().length === 0 || root.closest("[inert]")) return;
      const selection = window.getSelection();
      const insideViewer =
        root.contains(document.activeElement) ||
        (target ? root.contains(target) : false) ||
        Boolean(selection?.anchorNode && root.contains(selection.anchorNode));
      if (!insideViewer) return;
      event.preventDefault();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(codeContent);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, canFind, isTextPreviewActive]);

  const lastFind = useRef<{ query: string; index: number } | null>(null);
  const findHighlightOwnerRef = useRef<symbol>(Symbol("files-find"));
  useEffect(() => {
    const owner = findHighlightOwnerRef.current;
    if (!active || !findOpen || matches.count === 0 || isTextPreviewActive) {
      if (!findOpen || !matches.count) lastFind.current = null;
      clearOwnedFindHighlights(owner);
      return;
    }
    const container = codeContainerRef.current;
    if (!container) return;
    const lineEls = container.querySelectorAll<HTMLElement>("[data-code-line]");
    const rangeFor = (index: number) => {
      const lineEl = lineEls[matches.lines[index]];
      if (!lineEl) return null;
      return textRangeInElement(lineEl, matches.columns[index], matches.columns[index] + matches.length);
    };
    const from = Math.max(0, Math.min(activeFindIndex - MAX_PAINTED_FIND_RANGES / 2, matches.count - MAX_PAINTED_FIND_RANGES));
    const to = Math.min(matches.count, from + MAX_PAINTED_FIND_RANGES);
    const ranges: Range[] = [];
    for (let index = from; index < to; index += 1) {
      if (index === activeFindIndex) continue;
      const range = rangeFor(index);
      if (range) ranges.push(range);
    }
    const activeRange = rangeFor(activeFindIndex);
    paintOwnedFindHighlights(owner, ranges, activeRange ? [activeRange] : []);
    const cleanup = () => {
      clearOwnedFindHighlights(owner);
    };
    if (lastFind.current?.query === deferredFindQuery && lastFind.current.index === activeFindIndex) return cleanup;
    lastFind.current = { query: deferredFindQuery, index: activeFindIndex };
    const lineEl = lineEls[matches.lines[activeFindIndex]];
    lineEl?.scrollIntoView({ block: "nearest" });
    if (activeRange) {
      const rect = activeRange.getBoundingClientRect();
      const box = container.getBoundingClientRect();
      if (rect.right > box.right - 8) container.scrollLeft += rect.right - box.right + 48;
      else if (rect.left < box.left + 64) container.scrollLeft -= box.left + 64 - rect.left + 48;
    }
    return cleanup;
  }, [active, activeFindIndex, deferredFindQuery, findOpen, isTextPreviewActive, matches]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
  }, []);

  const stepFind = useCallback(
    (delta: number) => {
      if (matches.count === 0) return;
      setFindIndex((activeFindIndex + delta + matches.count) % matches.count);
    },
    [activeFindIndex, matches.count],
  );

  const gutterDigits = Math.max(2, String(codeLines.length).length);
  const gutterWidthClass =
    gutterDigits >= 5 ? "w-14" : gutterDigits === 4 ? "w-12" : "w-10";

  const showBlameColumn = Boolean(
    blameOpen && !isTextPreviewActive && codeLines.length > 0,
  );
  const blameEntries = useMemo(
    () => (showBlameColumn && blameRanges ? buildBlameLineMap(blameRanges, codeLines.length) : null),
    [blameRanges, codeLines.length, showBlameColumn],
  );

  useEffect(() => {
    setCodeContextMenu(null);
    setBlamePopover(null);
    setHoveredBlameHash(null);
  }, [textPath, blameOpen, effectivePreviewMode]);

  useEffect(() => {
    if (!codeContextMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (codeContextMenuRef.current?.contains(event.target as Node)) return;
      setCodeContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCodeContextMenu(null);
    };
    const close = () => setCodeContextMenu(null);
    const scroller = codeContainerRef.current;
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    scroller?.addEventListener("scroll", close, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      scroller?.removeEventListener("scroll", close);
    };
  }, [codeContextMenu]);

  useEffect(() => {
    if (!blamePopover) return;
    const onPointerDown = (event: MouseEvent) => {
      if (blamePopoverRef.current?.contains(event.target as Node)) return;
      setBlamePopover(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBlamePopover(null);
    };
    const close = () => setBlamePopover(null);
    const scroller = codeContainerRef.current;
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    scroller?.addEventListener("scroll", close, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      scroller?.removeEventListener("scroll", close);
    };
  }, [blamePopover]);

  const handleCodeContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const blameEl = target?.closest<HTMLElement>("[data-blame-line]");
      const blameEntry = blameEl
        ? (blameEntries?.[Number(blameEl.dataset.blameLine) - 1] ?? null)
        : null;

      const selection = typeof window !== "undefined" ? window.getSelection() : null;
      const selected = selection?.anchorNode && codeContainerRef.current?.contains(selection.anchorNode)
        ? selection.toString() : "";

      const itemCount =
        (canBlame && onToggleBlame ? 1 : 0) +
        (blameOpen && onRefreshBlame ? 1 : 0) +
        (blameEntry?.committed ? 2 : 0) +
        3;
      if (itemCount === 0) return;

      event.preventDefault();
      event.stopPropagation();
      setBlamePopover(null);
      const menuHeight = itemCount * CONTEXT_MENU_ITEM_HEIGHT + 16;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      const pos = clampContextMenuPosition(
        event.clientX,
        event.clientY,
        192,
        menuHeight,
        vw,
        vh,
      );
      setCodeContextMenu({ ...pos, blameEntry, selection: selected });
    },
    [blameEntries, blameOpen, canBlame, onRefreshBlame, onToggleBlame],
  );

  const openBlamePopover = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, entry: BlameLineEntry, lineNumber: number) => {
      event.stopPropagation();
      setCodeContextMenu(null);
      const rect = event.currentTarget.getBoundingClientRect();
      const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      const pos = clampContextMenuPosition(rect.right + 8, rect.top, 310, 148, vw, vh);
      setBlamePopover((prev) =>
        prev && prev.lineNumber === lineNumber && prev.entry.range.hash === entry.range.hash
          ? null
          : { entry, lineNumber, ...pos },
      );
    },
    [],
  );

  const renderBlameCell = useCallback(
    (lineNumber: number, entry: BlameLineEntry | null, wrapped: boolean) => {
      const sameCommitHovered = Boolean(
        entry?.committed && hoveredBlameHash && entry.range.hash === hoveredBlameHash,
      );
      const sameCommitActive = Boolean(
        entry?.committed &&
          blamePopover?.entry.committed &&
          entry.range.hash === blamePopover.entry.range.hash,
      );
      const bg = entry
        ? blameCellBackground(entry.heatLevel, sameCommitHovered || sameCommitActive)
        : undefined;
      const cellTitle = entry
        ? entry.committed
          ? `${entry.dateLabel} · ${entry.authorLabel} · ${entry.range.hash.slice(0, 8)}\n${entry.range.summary}`
          : msg("未提交的本地修改")
        : blameLoading
          ? msg("正在读取 Git 批注…")
          : msg("Git 批注");

      return (
        <button
          key={wrapped ? undefined : lineNumber}
          type="button"
          data-blame-line={lineNumber}
          style={bg ? { backgroundColor: bg } : undefined}
          title={cellTitle}
          onMouseEnter={() => setHoveredBlameHash(entry?.committed ? entry.range.hash : null)}
          onMouseLeave={() => setHoveredBlameHash(null)}
          onClick={(e) => {
            if (entry) openBlamePopover(e, entry, lineNumber);
          }}
          className={`${
            wrapped ? "flex w-[168px] shrink-0 items-start" : "blame-gutter-cell flex w-full items-center"
          } select-none gap-1.5 border-r border-line/40 px-2 text-left font-sans text-[11.5px] transition-colors ${
            entry ? "cursor-pointer" : "cursor-default"
          } ${bg ? "" : "bg-canvas"}`}
        >
          {entry ? (
            entry.committed ? (
              <>
                <span className="w-[66px] shrink-0 tabular-nums text-ink/80">{entry.dateLabel}</span>
                <span className="min-w-0 flex-1 truncate text-ink/90">{entry.authorLabel}</span>
              </>
            ) : (
              <span className="truncate italic text-muted">{msg("未提交")}</span>
            )
          ) : blameLoading && lineNumber === 1 ? (
            <span className="truncate text-subtle">{msg("正在读取 Git 批注…")}</span>
          ) : null}
        </button>
      );
    },
    [blameLoading, blamePopover, hoveredBlameHash, openBlamePopover, uiLang],
  );

  const wrappedCodeRows = useMemo(
    () =>
      wrapLines
        ? codeLines.map((line, idx) => {
            const lineNumber = idx + 1;
            const isHighlighted =
              highlightLines !== null &&
              highlightLines !== undefined &&
              lineNumber >= highlightLines.start &&
              lineNumber <= highlightLines.end;
            const htmlLine = highlightedLines?.[idx];
            const blameEntry = blameEntries?.[idx] ?? null;

            return (
              <div
                key={idx}
                data-line-number={lineNumber}
                className={`flex min-h-[19px] items-stretch transition-colors ${
                  isHighlighted
                    ? `bg-blue-soft/65 shadow-[inset_2px_0_0_var(--blue)]${highlightLines?.flash ? " jump-flash" : ""}`
                    : "hover:bg-hover/40"
                }`}
              >
                {showBlameColumn && renderBlameCell(lineNumber, blameEntry, true)}
                <button
                  type="button"
                  onClick={() => onSelectLine?.(lineNumber)}
                  title={msg("第 {line} 行", { line: lineNumber })}
                  className={`${gutterWidthClass} shrink-0 select-none border-r border-line/40 px-2 text-right text-code-sm transition-colors hover:text-ink ${
                    isHighlighted
                      ? "bg-blue-soft/40 font-medium text-blue"
                      : "bg-canvas text-subtle"
                  }`}
                >
                  {lineNumber}
                </button>
                {htmlLine !== undefined ? (
                  <span
                    data-code-line={lineNumber}
                    className="min-w-0 flex-1 select-text whitespace-pre-wrap pl-3 pr-4 text-ink [overflow-wrap:anywhere]"
                    dangerouslySetInnerHTML={{
                      __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                    }}
                  />
                ) : (
                  <span
                    data-code-line={lineNumber}
                    className="min-w-0 flex-1 select-text whitespace-pre-wrap pl-3 pr-4 text-ink [overflow-wrap:anywhere]"
                  >
                    {line.length > 0 ? line : "\u200B"}
                  </span>
                )}
              </div>
            );
          })
        : null,
    [
      blameEntries,
      codeLines,
      gutterWidthClass,
      highlightLines,
      highlightedLines,
      onSelectLine,
      renderBlameCell,
      showBlameColumn,
      uiLang,
      wrapLines,
    ],
  );

  const blameColumn = useMemo(
    () =>
      !wrapLines && showBlameColumn
        ? codeLines.map((_, idx) => renderBlameCell(idx + 1, blameEntries?.[idx] ?? null, false))
        : null,
    [blameEntries, codeLines, renderBlameCell, showBlameColumn, wrapLines],
  );

  const gutterColumn = useMemo(
    () =>
      !wrapLines
        ? codeLines.map((_, idx) => {
            const lineNumber = idx + 1;
            const isHighlighted =
              highlightLines !== null &&
              highlightLines !== undefined &&
              lineNumber >= highlightLines.start &&
              lineNumber <= highlightLines.end;

            return (
              <button
                key={idx}
                type="button"
                data-line-number={lineNumber}
                onClick={() => onSelectLine?.(lineNumber)}
                title={msg("第 {line} 行", { line: lineNumber })}
                className={`code-viewer-gutter-row block w-full select-none px-2 text-right text-code-sm transition-colors hover:text-ink ${
                  isHighlighted
                    ? "bg-blue-soft/40 font-medium text-blue"
                    : "bg-canvas text-subtle"
                }`}
              >
                {lineNumber}
              </button>
            );
          })
        : null,
    [codeLines, highlightLines, onSelectLine, uiLang, wrapLines],
  );

  const continuousCodeSpans = useMemo(
    () =>
      !wrapLines
        ? codeLines.map((line, idx) => {
            const lineNumber = idx + 1;
            const htmlLine = highlightedLines?.[idx];
            const isLast = idx === codeLines.length - 1;
            const trailingNewline = !isLast ? "\n" : line.length === 0 ? "\n" : null;

            return (
              <Fragment key={idx}>
                {htmlLine !== undefined ? (
                  <span
                    data-code-line={lineNumber}
                    dangerouslySetInnerHTML={{ __html: htmlLine }}
                  />
                ) : (
                  <span data-code-line={lineNumber}>{line}</span>
                )}
                {trailingNewline}
              </Fragment>
            );
          })
        : null,
    [codeLines, highlightedLines, wrapLines],
  );

  const highlightBandStyle = useMemo(() => {
    if (wrapLines || !highlightLines || codeLines.length === 0) return null;
    const start = Math.max(1, Math.min(highlightLines.start, codeLines.length));
    const end = Math.max(start, Math.min(highlightLines.end, codeLines.length));
    return {
      top: `calc(${start - 1} * var(--code-line-height))`,
      height: `calc(${end - start + 1} * var(--code-line-height))`,
    };
  }, [codeLines.length, highlightLines, wrapLines]);

  if (!selectedPath) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-canvas px-6 text-center">
        <IconFile size={24} className="text-subtle" />
        <p className="text-[12.5px] text-muted">{msg("双击左侧文件打开标签页")}</p>
      </div>
    );
  }

  return (
    <div ref={viewerRef} data-find-scope="files" className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* Sticky File Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-canvas px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {onToggleTree && (
            <button
              type="button"
              onClick={onToggleTree}
              title={treeVisible ? msg("收起文件树") : msg("展开文件树")}
              aria-label={treeVisible ? msg("收起文件树") : msg("展开文件树")}
              aria-expanded={treeVisible}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderTree size={14} />
            </button>
          )}

          {isExternal && (
            <span
              title={msg("工作区外文件（只读预览）")}
              className="shrink-0 rounded-[5px] bg-hover px-1.5 py-px text-[10.5px] font-medium text-muted"
            >
              {msg("外部")}
            </span>
          )}

          <div
            className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden font-mono text-ui-sm"
            title={displayPath}
          >
            {breadcrumbs.dirs.length > 0 && (
              <>
                <span className="min-w-0 truncate text-muted">
                  {displayPath.startsWith("/") ? "/" : ""}
                  {breadcrumbs.dirs.join(" / ")}
                </span>
                <span className="shrink-0 text-subtle">/</span>
              </>
            )}
            <span
              className={`min-w-0 truncate font-medium text-ink ${
                breadcrumbs.dirs.length > 0 ? "max-w-[70%] shrink-0" : "flex-1"
              }`}
            >
              {breadcrumbs.dirs.length === 0 && displayPath.startsWith("/") ? "/" : ""}
              {breadcrumbs.fileName || displayPath}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {fileContent && (
            <span className="hidden text-code-sm text-subtle sm:inline">
              {formatFileSize(fileContent.size)}
              {fileContent.language ? ` · ${fileContent.language}` : ""}
            </span>
          )}

          {previewKind &&
            !fileContent?.isBinary &&
            (fileContent?.content !== null || fileContent?.previewUrl || fileContent?.mediaUrl) && (
            <div
              role="group"
              aria-label={msg("文件显示模式")}
              className="seg-track inline-flex h-6 items-center p-0.5"
            >
              <button
                type="button"
                onClick={() => handleTogglePreview(false)}
                aria-pressed={!effectivePreviewMode}
                className={`inline-flex h-full items-center rounded-[5px] px-2 text-ui-xs font-medium transition-colors ${
                  !effectivePreviewMode ? "seg-thumb text-ink" : "text-muted hover:text-ink"
                }`}
              >
                {msg("源码")}
              </button>
              <button
                type="button"
                onClick={() => handleTogglePreview(true)}
                aria-pressed={effectivePreviewMode}
                className={`inline-flex h-full items-center rounded-[5px] px-2 text-ui-xs font-medium transition-colors ${
                  effectivePreviewMode ? "seg-thumb text-ink" : "text-muted hover:text-ink"
                }`}
              >
                {msg("预览")}
              </button>
            </div>
          )}

          {fileContent &&
            fileContent.content !== null &&
            !fileContent.isBinary &&
            !isTextPreviewActive && (
              <button
                type="button"
                onClick={onToggleWrap}
                aria-pressed={wrapLines}
                title={msg("自动换行")}
                aria-label={msg("自动换行")}
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
                  wrapLines ? "bg-active text-ink" : "text-muted"
                }`}
              >
                <IconWrapText size={13.5} />
              </button>
            )}

          <button
            type="button"
            onClick={onCopyPath}
            title={
              copiedPath
                ? msg("已复制路径")
                : isExternal
                  ? msg("复制绝对路径")
                  : msg("复制相对路径")
            }
            aria-label={msg("复制路径")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {copiedPath ? (
              <IconCheck size={13} className="text-ok" />
            ) : (
              <IconCopy size={13} />
            )}
          </button>

          {isExternal && onRevealInFinder && (
            <button
              type="button"
              onClick={onRevealInFinder}
              title={msg("在 Finder 中打开")}
              aria-label={msg("在 Finder 中打开")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderOpen size={13.5} />
            </button>
          )}

          {onOpenFullscreen && (
            <button
              type="button"
              onClick={onOpenFullscreen}
              title={msg("全屏查看")}
              aria-label={msg("全屏查看")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconMaximize size={13} />
            </button>
          )}
        </div>
      </div>

      {findOpen && canFind && (
        <div
          role="search"
          className="popover-panel mx-3 my-1.5 flex h-9 max-w-[calc(100%-1.5rem)] shrink-0 items-center gap-1 self-end px-2"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !findImeGuard.isImeEvent(event)) {
              event.preventDefault();
              event.stopPropagation();
              closeFind();
            }
          }}
        >
          <input
            autoCorrect="off"
            autoCapitalize="off"
            ref={findInputRef}
            value={findQuery}
            onChange={(event) => {
              setFindQuery(event.target.value);
              setFindIndex(0);
            }}
            onCompositionStart={findImeGuard.onCompositionStart}
            onCompositionEnd={findImeGuard.onCompositionEnd}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || findImeGuard.isImeEvent(event)) return;
              event.preventDefault();
              stepFind(event.shiftKey ? -1 : 1);
            }}
            placeholder={msg("在文件中查找")}
            aria-label={msg("在文件中查找")}
            spellCheck={false}
            autoComplete="off"
            className="h-6 w-44 min-w-0 bg-transparent px-1 text-ui-sm text-ink outline-none placeholder:text-muted"
          />
          <span className="min-w-[44px] text-center text-code-sm text-muted">
            {findQuery === "" ? "" : matches.count === 0 ? msg("无结果") : `${activeFindIndex + 1}/${matches.count}`}
          </span>
          <button
            type="button"
            onClick={() => stepFind(-1)}
            disabled={matches.count === 0}
            title={msg("上一个 (Shift+Enter)")}
            aria-label={msg("上一个匹配")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
          >
            <IconChevronDown size={13} className="rotate-180" />
          </button>
          <button
            type="button"
            onClick={() => stepFind(1)}
            disabled={matches.count === 0}
            title={msg("下一个 (Enter)")}
            aria-label={msg("下一个匹配")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
          >
            <IconChevronDown size={13} />
          </button>
          <button
            type="button"
            onClick={closeFind}
            title={msg("关闭 (Esc)")}
            aria-label={msg("关闭查找")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={12} />
          </button>
        </div>
      )}
      {filePicker && cwd && tabId && (
        <FilePicker
          cwd={cwd}
          tabId={tabId}
          choices={filePicker.entries}
          onClose={() => setFilePicker(null)}
          onChoose={(entry) => chooseFileEntry(entry, filePicker.ref)}
        />
      )}
      {symbolPicker && (
        <SymbolMatchesPicker
          symbol={symbolPicker.symbol}
          ownerType={symbolPicker.ownerType}
          mode={symbolPicker.mode}
          matches={symbolPicker.matches}
          onClose={() => setSymbolPicker(null)}
          onChoose={openSymbolMatch}
        />
      )}

      {/* Viewer Body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading && !fileContent ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-[12.5px] text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>{msg("正在读取文件…")}</span>
          </div>
        ) : error ? (
          <div className="p-3">
            <div className="flex items-start justify-between gap-2 rounded-lg border border-danger/30 bg-danger/10 p-3 text-[12.5px] text-danger">
              <div className="flex min-w-0 items-start gap-2">
                <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">{msg("读取文件失败：{error}", { error })}</span>
              </div>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="shrink-0 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-danger transition-colors hover:bg-danger/15"
                >
                  {msg("重试")}
                </button>
              )}
            </div>
          </div>
        ) : !fileContent ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <IconFile size={24} className="text-subtle" />
            <p className="text-[12.5px] text-muted">{msg("双击左侧文件打开标签页")}</p>
          </div>
        ) : hasRasterImage ? (
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-5">
            {activeImageSrc && !imageError ? (
              <div className="flex max-h-full max-w-full flex-col items-center gap-2.5 rounded-xl border border-line bg-surface/60 p-4">
                <button
                  ref={imageTriggerRef}
                  type="button"
                  onClick={() => setLightboxOpen(true)}
                  title={msg("点击查看大图")}
                  aria-label={msg("点击查看大图")}
                  className={`relative flex cursor-zoom-in items-center justify-center overflow-hidden rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-strong ${
                    usesCheckerboard ? "preview-checkerboard p-1" : ""
                  }`}
                >
                  {!imageLoaded && !imageResolving && (
                    <span className="spinner absolute !h-5 !w-5" aria-hidden="true" />
                  )}
                  <img
                    key={activeImageSrc}
                    ref={viewerImgRef}
                    src={activeImageSrc}
                    alt={fileContent.name}
                    onLoad={(event) => {
                      setImageLoaded(true);
                      const img = event.currentTarget;
                      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                        setImageDims({ w: img.naturalWidth, h: img.naturalHeight });
                      }
                    }}
                    onError={() => {
                      if (
                        !useFallbackDataUrl &&
                        fallbackImageDataUrl &&
                        activeImageSrc !== fallbackImageDataUrl
                      ) {
                        setUseFallbackDataUrl(true);
                        return;
                      }
                      setImageError(true);
                      setImageLoaded(false);
                    }}
                    className={`max-h-[70vh] max-w-full rounded object-contain transition-opacity duration-150 ${
                      imageLoaded ? "opacity-100" : "opacity-0"
                    }`}
                  />
                </button>
                <span className="font-mono text-[11px] text-muted">
                  {fileContent.name}
                  {imageDims ? ` · ${imageDims.w} × ${imageDims.h}` : ""}
                  {` · ${formatFileSize(fileContent.size)}`}
                </span>
              </div>
            ) : (
              <div className="flex max-w-[360px] flex-col items-center gap-2.5 text-center text-[12.5px] text-muted">
                <IconImage size={24} className="text-subtle" />
                <span>
                  {imageResolving
                    ? msg("正在加载图片…")
                    : imageError
                      ? msg("当前图片格式暂不支持内置预览")
                      : msg("无法加载图片预览")}
                </span>
                <span className="font-mono text-[11px] text-subtle">
                  {fileContent.name} · {formatFileSize(fileContent.size)}
                </span>
                {!imageResolving && (canRevealMedia || canOpenMediaExternally) && (
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    {canRevealMedia && (
                      <button
                        type="button"
                        onClick={() => {
                          if (onRevealInFinder) {
                            onRevealInFinder();
                          } else if (mediaRevealTarget && bridge.revealInFinder) {
                            void bridge
                              .revealInFinder(mediaRevealTarget.cwd, mediaRevealTarget.relPath)
                              .catch((err) => {
                                useApp
                                  .getState()
                                  .showToast(
                                    msg("无法在 Finder 中打开：{error}", {
                                      error: formatError(err),
                                    }),
                                    "error",
                                  );
                              });
                          }
                        }}
                        className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                      >
                        {msg("在 Finder 中显示")}
                      </button>
                    )}
                    {canOpenMediaExternally && mediaActionPath && (
                      <button
                        type="button"
                        onClick={() => {
                          void bridge.openMediaFile?.(mediaActionPath).catch((err) => {
                            useApp
                              .getState()
                              .showToast(
                                msg("打开失败：{error}", { error: formatError(err) }),
                                "error",
                              );
                          });
                        }}
                        className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                      >
                        {msg("用系统应用打开")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {lightboxOpen && lightboxItems.length > 0 && (
              <MediaLightbox
                items={lightboxItems}
                index={0}
                cwd={cwd}
                returnFocusTo={imageTriggerRef.current}
                onChangeIndex={() => {}}
                onClose={() => setLightboxOpen(false)}
              />
            )}
          </div>
        ) : binaryMediaKind === "video" ? (
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-5">
            {stampedMediaUrl && !mediaError ? (
              <div className="flex max-h-full max-w-full flex-col items-center gap-2.5 rounded-xl border border-line bg-surface/60 p-4">
                <video
                  key={stampedMediaUrl}
                  src={stampedMediaUrl}
                  controls
                  playsInline
                  preload="metadata"
                  onError={() => setMediaError(true)}
                  className="max-h-[72vh] max-w-full rounded-lg bg-black"
                />
                <span className="font-mono text-[11px] text-muted">
                  {fileContent.name} · {formatFileSize(fileContent.size)}
                </span>
              </div>
            ) : (
              <div className="flex max-w-[360px] flex-col items-center gap-2.5 text-center text-[12.5px] text-muted">
                <IconVideo size={24} className="text-subtle" />
                <span>
                  {mediaError
                    ? msg("当前视频格式暂不支持内置预览")
                    : msg("无法加载视频预览")}
                </span>
                <span className="font-mono text-[11px] text-subtle">
                  {fileContent.name} · {formatFileSize(fileContent.size)}
                </span>
                {(canRevealMedia || canOpenMediaExternally) && (
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    {canRevealMedia && (
                      <button
                        type="button"
                        onClick={() => {
                          if (onRevealInFinder) {
                            onRevealInFinder();
                          } else if (mediaRevealTarget && bridge.revealInFinder) {
                            void bridge
                              .revealInFinder(mediaRevealTarget.cwd, mediaRevealTarget.relPath)
                              .catch((err) => {
                                useApp
                                  .getState()
                                  .showToast(
                                    msg("无法在 Finder 中打开：{error}", {
                                      error: formatError(err),
                                    }),
                                    "error",
                                  );
                              });
                          }
                        }}
                        className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                      >
                        {msg("在 Finder 中显示")}
                      </button>
                    )}
                    {canOpenMediaExternally && mediaActionPath && (
                      <button
                        type="button"
                        onClick={() => {
                          void bridge.openMediaFile?.(mediaActionPath).catch((err) => {
                            useApp
                              .getState()
                              .showToast(
                                msg("打开失败：{error}", { error: formatError(err) }),
                                "error",
                              );
                          });
                        }}
                        className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                      >
                        {msg("用系统应用打开")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : binaryMediaKind === "audio" ? (
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-5">
            {stampedMediaUrl && !mediaError ? (
              <div className="flex w-full max-w-[440px] flex-col items-center gap-3 rounded-xl border border-line bg-surface/60 p-5">
                <div className="flex h-11 w-11 items-center justify-center rounded-full bg-hover text-muted">
                  <IconMusic size={20} />
                </div>
                <div className="max-w-full truncate font-mono text-[12px] font-medium text-ink">
                  {fileContent.name}
                </div>
                <audio
                  key={stampedMediaUrl}
                  src={stampedMediaUrl}
                  controls
                  preload="metadata"
                  onError={() => setMediaError(true)}
                  className="w-full"
                />
                <span className="font-mono text-[11px] text-muted">
                  {formatFileSize(fileContent.size)}
                </span>
              </div>
            ) : (
              <div className="flex max-w-[360px] flex-col items-center gap-2.5 text-center text-[12.5px] text-muted">
                <IconMusic size={24} className="text-subtle" />
                <span>
                  {mediaError
                    ? msg("当前音频格式暂不支持内置预览")
                    : msg("无法加载音频预览")}
                </span>
                <span className="font-mono text-[11px] text-subtle">
                  {fileContent.name} · {formatFileSize(fileContent.size)}
                </span>
                {(canRevealMedia || canOpenMediaExternally) && (
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    {canRevealMedia && (
                      <button
                        type="button"
                        onClick={() => {
                          if (onRevealInFinder) {
                            onRevealInFinder();
                          } else if (mediaRevealTarget && bridge.revealInFinder) {
                            void bridge
                              .revealInFinder(mediaRevealTarget.cwd, mediaRevealTarget.relPath)
                              .catch((err) => {
                                useApp
                                  .getState()
                                  .showToast(
                                    msg("无法在 Finder 中打开：{error}", {
                                      error: formatError(err),
                                    }),
                                    "error",
                                  );
                              });
                          }
                        }}
                        className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                      >
                        {msg("在 Finder 中显示")}
                      </button>
                    )}
                    {canOpenMediaExternally && mediaActionPath && (
                      <button
                        type="button"
                        onClick={() => {
                          void bridge.openMediaFile?.(mediaActionPath).catch((err) => {
                            useApp
                              .getState()
                              .showToast(
                                msg("打开失败：{error}", { error: formatError(err) }),
                                "error",
                              );
                          });
                        }}
                        className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                      >
                        {msg("用系统应用打开")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : binaryMediaKind === "pdf" ? (
          stampedMediaUrl ? (
            <iframe
              key={stampedMediaUrl}
              src={stampedMediaUrl}
              title={fileContent.name}
              className="min-h-0 w-full flex-1 border-0 bg-canvas"
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-[12.5px] text-muted">
              <IconFile size={24} className="text-subtle" />
              <span>{msg("当前环境暂不支持内置 PDF 预览")}</span>
              <span className="font-mono text-[11px] text-subtle">
                {fileContent.name} · {formatFileSize(fileContent.size)}
              </span>
              {(canRevealMedia || canOpenMediaExternally) && (
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  {canRevealMedia && (
                    <button
                      type="button"
                      onClick={() => {
                        if (onRevealInFinder) {
                          onRevealInFinder();
                        } else if (mediaRevealTarget && bridge.revealInFinder) {
                          void bridge
                            .revealInFinder(mediaRevealTarget.cwd, mediaRevealTarget.relPath)
                            .catch((err) => {
                              useApp
                                .getState()
                                .showToast(
                                  msg("无法在 Finder 中打开：{error}", {
                                    error: formatError(err),
                                  }),
                                  "error",
                                );
                            });
                        }
                      }}
                      className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                    >
                      {msg("在 Finder 中显示")}
                    </button>
                  )}
                  {canOpenMediaExternally && mediaActionPath && (
                    <button
                      type="button"
                      onClick={() => {
                        void bridge.openMediaFile?.(mediaActionPath).catch((err) => {
                          useApp
                            .getState()
                            .showToast(
                              msg("打开失败：{error}", { error: formatError(err) }),
                              "error",
                            );
                        });
                      }}
                      className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                    >
                      {msg("用系统应用打开")}
                    </button>
                  )}
                </div>
              )}
            </div>
          )
        ) : fileContent.isImage && fileContent.isBinary ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-[12.5px] text-muted">
            <IconImage size={24} className="text-subtle" />
            <span>
              {msg("图片文件较大（{size}），暂无法在当前环境预览。", { size: formatFileSize(fileContent.size) })}
            </span>
          </div>
        ) : fileContent.isBinary || fileContent.content === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-[12.5px] text-muted">
            <IconFile size={24} className="text-subtle" />
            <span>
              {fileContent.size > 0
                ? msg("二进制文件，不支持文本预览（{size}）", { size: formatFileSize(fileContent.size) })
                : msg("二进制文件，不支持文本预览")}
            </span>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {fileContent.truncated &&
              !(
                (previewKind === "html" && isTextPreviewActive && stampedPreviewUrl) ||
                (previewKind === "svg" && isTextPreviewActive && stampedMediaUrl)
              ) && (
              <div className="shrink-0 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-[11.5px] text-warn">
                {msg("文件较大（{size}），仅展示前段内容。", { size: formatFileSize(fileContent.size) })}
              </div>
            )}

            {previewKind === "markdown" && isTextPreviewActive ? (
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                {fileContent.content.length === 0 ? (
                  <p className="text-[12.5px] italic text-subtle">{msg("（空文件）")}</p>
                ) : (
                  <Markdown text={fileContent.content} />
                )}
              </div>
            ) : previewKind === "html" && isTextPreviewActive ? (
              stampedPreviewUrl ? (
                <iframe
                  key={stampedPreviewUrl}
                  src={stampedPreviewUrl}
                  title={fileContent.name}
                  sandbox="allow-scripts allow-forms allow-popups"
                  className="min-h-0 w-full flex-1 border-0 bg-white"
                />
              ) : fileContent.content.length === 0 ? (
                <div className="flex flex-1 items-center justify-center text-[12.5px] italic text-subtle">
                  {msg("（空文件）")}
                </div>
              ) : (
                <iframe
                  key={`${fileContent.path}:${fileContent.stamp ?? fileContent.size}`}
                  srcDoc={fileContent.content}
                  title={fileContent.name}
                  sandbox="allow-forms allow-popups"
                  className="min-h-0 w-full flex-1 border-0 bg-white"
                />
              )
            ) : previewKind === "svg" && isTextPreviewActive ? (
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-5">
                {svgPreviewSrc && !svgError ? (
                  <div className="flex max-h-full max-w-full flex-col items-center gap-2.5 rounded-xl border border-line bg-surface/60 p-4">
                    <button
                      ref={imageTriggerRef}
                      type="button"
                      onClick={() => setLightboxOpen(true)}
                      title={msg("点击查看大图")}
                      aria-label={msg("点击查看大图")}
                      className="preview-checkerboard relative flex min-h-[120px] min-w-[120px] cursor-zoom-in items-center justify-center overflow-hidden rounded p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-strong"
                    >
                      <img
                        key={svgPreviewSrc}
                        ref={svgImgRef}
                        src={svgPreviewSrc}
                        alt={fileContent.name}
                        onLoad={(event) => {
                          const img = event.currentTarget;
                          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                            setSvgDims({ w: img.naturalWidth, h: img.naturalHeight });
                          }
                        }}
                        onError={() => setSvgError(true)}
                        className="max-h-[68vh] max-w-full object-contain"
                      />
                    </button>
                    <span className="font-mono text-[11px] text-muted">
                      {fileContent.name}
                      {svgDims ? ` · ${svgDims.w} × ${svgDims.h}` : ""}
                      {` · ${formatFileSize(fileContent.size)}`}
                    </span>
                  </div>
                ) : (
                  <div className="flex max-w-[360px] flex-col items-center gap-2.5 text-center text-[12.5px] text-muted">
                    <IconImage size={24} className="text-subtle" />
                    <span>{msg("无法渲染 SVG 预览")}</span>
                    <button
                      type="button"
                      onClick={() => handleTogglePreview(false)}
                      className="rounded-lg border border-line bg-surface px-3 py-1 text-[12px] text-ink transition-colors hover:bg-hover"
                    >
                      {msg("查看源码")}
                    </button>
                  </div>
                )}
                {lightboxOpen && lightboxItems.length > 0 && (
                  <MediaLightbox
                    items={lightboxItems}
                    index={0}
                    cwd={cwd}
                    returnFocusTo={imageTriggerRef.current}
                    onChangeIndex={() => {}}
                    onClose={() => setLightboxOpen(false)}
                  />
                )}
              </div>
            ) : previewKind === "csv" && isTextPreviewActive ? (
              !parsedCsv || (parsedCsv.headers.length === 0 && parsedCsv.rows.length === 0) ? (
                <div className="flex flex-1 items-center justify-center text-[12.5px] italic text-subtle">
                  {msg("（空文件）")}
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col">
                  {parsedCsv.truncated && !fileContent.truncated && (
                    <div className="shrink-0 border-b border-line bg-surface/70 px-3 py-1.5 text-[11.5px] text-muted">
                      {msg("仅展示前 {shown} 行（共 {total} 行）", {
                        shown: parsedCsv.rows.length,
                        total: parsedCsv.totalRows,
                      })}
                    </div>
                  )}
                  <div className="min-h-0 flex-1 overflow-auto">
                    <table className="w-full border-collapse text-left text-[12px] text-ink">
                      <thead className="sticky top-0 z-10 bg-surface">
                        <tr className="border-b border-line">
                          <th className="w-10 select-none border-r border-line/60 px-2.5 py-1.5 text-right font-mono text-[11px] font-normal text-subtle">
                            #
                          </th>
                          {Array.from({ length: parsedCsv.columnCount }, (_, colIdx) => (
                            <th
                              key={colIdx}
                              className="whitespace-nowrap border-r border-line/60 px-3 py-1.5 font-medium text-ink-strong last:border-r-0"
                            >
                              {parsedCsv.headers[colIdx] ?? ""}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {parsedCsv.rows.map((row, rowIdx) => (
                          <tr
                            key={rowIdx}
                            className="border-b border-line/50 transition-colors hover:bg-hover/40"
                          >
                            <td className="select-none border-r border-line/60 px-2.5 py-1.5 text-right font-mono text-[11px] tabular-nums text-subtle">
                              {rowIdx + 1}
                            </td>
                            {Array.from({ length: parsedCsv.columnCount }, (_, colIdx) => (
                              <td
                                key={colIdx}
                                className="max-w-[320px] whitespace-pre-wrap break-words border-r border-line/50 px-3 py-1.5 align-top tabular-nums last:border-r-0"
                              >
                                {row[colIdx] ?? ""}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            ) : codeLines.length === 0 ? (
              <div className="flex flex-1 items-center justify-center text-[12.5px] italic text-subtle">
                {msg("（空文件）")}
              </div>
            ) : (
              <div
                ref={codeContainerRef}
                tabIndex={-1}
                onMouseMove={handleCodeMouseMove}
                onMouseDown={handleCodeMouseDown}
                onClick={handleCodeClick}
                onContextMenu={handleCodeContextMenu}
                onMouseLeave={clearReferenceHover}
                onScroll={() => {
                  clearReferenceHover();
                  if (tabId) notifyWorkspaceFileScrollChanged(tabId);
                }}
                className={`code-viewer ${highlightContainerClass({ language })} min-h-0 flex-1 outline-none ${
                  wrapLines ? "overflow-y-auto" : "overflow-auto"
                } bg-canvas py-2 font-mono text-code`}
              >
                {wrapLines ? (
                  <div
                    ref={(el) => {
                      codeSelectionRef.current = el;
                    }}
                    className="min-w-0 leading-[1.6]"
                  >
                    {wrappedCodeRows}
                  </div>
                ) : (
                  <div className="flex min-w-full w-max items-stretch">
                    <div className="sticky left-0 z-10 flex shrink-0 select-none bg-canvas">
                      {showBlameColumn && (
                        <div
                          data-blame-gutter="true"
                          className="w-[168px] shrink-0 bg-canvas"
                        >
                          {blameColumn}
                        </div>
                      )}
                      <div
                        data-gutter="true"
                        className={`${gutterWidthClass} shrink-0 border-r border-line/40 bg-canvas`}
                      >
                        {gutterColumn}
                      </div>
                    </div>
                    <div className="relative min-w-0 flex-1">
                      {highlightBandStyle && (
                        <div
                          key={highlightLines?.seq}
                          aria-hidden="true"
                          style={highlightBandStyle}
                          className={`pointer-events-none absolute inset-x-0 bg-blue-soft/65 shadow-[inset_2px_0_0_var(--blue)]${
                            highlightLines?.flash ? " jump-flash" : ""
                          }`}
                        />
                      )}
                      <pre
                        ref={(el) => {
                          codeSelectionRef.current = el;
                        }}
                        className="code-viewer-pre relative z-[1] m-0 select-text whitespace-pre pl-3 pr-4 font-mono text-code text-ink"
                      >
                        {continuousCodeSpans}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {codeContextMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={codeContextMenuRef}
            role="menu"
            aria-label={msg("代码操作菜单")}
            style={{ top: codeContextMenu.top, left: codeContextMenu.left }}
            className="popover-panel fixed z-50 flex w-[192px] flex-col gap-0.5 p-1"
            onContextMenu={(event) => event.preventDefault()}
          >
            <button type="button" role="menuitem" disabled={!codeContextMenu.selection}
              onClick={() => { void writeClipboardText(codeContextMenu.selection); setCodeContextMenu(null); }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover disabled:opacity-40">
              <IconCopy size={13.5} className="text-muted" />
              <span>{msg("复制")}</span>
            </button>
            {canBlame && onToggleBlame && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setCodeContextMenu(null);
                  onToggleBlame();
                }}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
              >
                <IconGitGraph size={13.5} className="text-muted" />
                <span>{blameOpen ? msg("关闭 Git 批注") : msg("使用 Git 批注")}</span>
              </button>
            )}
            {blameOpen && onRefreshBlame && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setCodeContextMenu(null);
                  onRefreshBlame();
                }}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
              >
                <IconRefresh size={13.5} className="text-muted" />
                <span>{msg("刷新 Git 批注")}</span>
              </button>
            )}
            {codeContextMenu.blameEntry?.committed && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const hash = codeContextMenu.blameEntry?.range.hash;
                    setCodeContextMenu(null);
                    if (!hash) return;
                    void writeClipboardText(hash).then((ok) => {
                      if (ok) useApp.getState().showToast(msg("已复制提交哈希"), "info");
                    });
                  }}
                  className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                >
                  <IconCopy size={13.5} className="text-muted" />
                  <span>{msg("复制提交哈希")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const summary = codeContextMenu.blameEntry?.range.summary;
                    setCodeContextMenu(null);
                    if (!summary) return;
                    void writeClipboardText(summary).then((ok) => {
                      if (ok) useApp.getState().showToast(msg("已复制提交信息"), "info");
                    });
                  }}
                  className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                >
                  <IconCopy size={13.5} className="text-muted" />
                  <span>{msg("复制提交信息")}</span>
                </button>
              </>
            )}
            {((canBlame && onToggleBlame) || (blameOpen && onRefreshBlame)) && (
              <div className="my-0.5 h-px bg-line" role="separator" />
            )}
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={wrapLines}
              onClick={() => {
                setCodeContextMenu(null);
                onToggleWrap();
              }}
              className="flex items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              <span className="flex items-center gap-2">
                <IconWrapText size={13.5} className="text-muted" />
                <span>{msg("自动换行")}</span>
              </span>
              {wrapLines && <IconCheck size={13} className="text-blue" />}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setCodeContextMenu(null);
                onCopyPath();
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              <IconCopy size={13.5} className="text-muted" />
              <span>{isExternal ? msg("复制绝对路径") : msg("复制相对路径")}</span>
            </button>
          </div>,
          document.body,
        )}

      {blamePopover &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={blamePopoverRef}
            role="dialog"
            aria-label={msg("提交详情")}
            style={{ top: blamePopover.top, left: blamePopover.left }}
            className="popover-panel fixed z-50 w-[308px] max-w-[calc(100vw-16px)] p-3 text-ui-sm text-ink"
          >
            {blamePopover.entry.committed ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 rounded bg-blue-soft px-1.5 py-0.5 font-mono text-code-sm font-medium text-blue">
                      {blamePopover.entry.range.hash.slice(0, 8)}
                    </span>
                    <span className="truncate font-medium text-ink-strong">
                      {blamePopover.entry.authorLabel}
                    </span>
                  </div>
                  <button
                    type="button"
                    title={msg("复制提交哈希")}
                    aria-label={msg("复制提交哈希")}
                    onClick={() => {
                      void writeClipboardText(blamePopover.entry.range.hash).then((ok) => {
                        if (ok) useApp.getState().showToast(msg("已复制提交哈希"), "info");
                      });
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconCopy size={13} />
                  </button>
                </div>
                {blamePopover.entry.range.summary && (
                  <p className="break-words text-[12.5px] leading-snug text-ink">
                    {blamePopover.entry.range.summary}
                  </p>
                )}
                <div className="flex items-center justify-between gap-2 text-ui-xs text-muted">
                  <span className="tabular-nums">
                    {formatBlameDateTime(blamePopover.entry.range.authorTime)}
                  </span>
                  <span>
                    {blamePopover.entry.range.lineCount > 1
                      ? msg("第 {start}–{end} 行", {
                          start: blamePopover.entry.range.startLine,
                          end:
                            blamePopover.entry.range.startLine +
                            blamePopover.entry.range.lineCount -
                            1,
                        })
                      : msg("第 {line} 行", { line: blamePopover.entry.range.startLine })}
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className="font-medium text-ink-strong">{msg("未提交的本地修改")}</div>
                <div className="text-ui-xs text-muted">
                  {blamePopover.entry.range.lineCount > 1
                    ? msg("第 {start}–{end} 行", {
                        start: blamePopover.entry.range.startLine,
                        end:
                          blamePopover.entry.range.startLine +
                          blamePopover.entry.range.lineCount -
                          1,
                      })
                    : msg("第 {line} 行", { line: blamePopover.entry.range.startLine })}
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function FilesPane({
  tab,
  workbenchTabId,
  fileTabs,
  fileRevealRequest,
  active,
  fullscreen,
  onRequestFullscreen,
}: FilesPaneProps) {
  const { showToast } = useApp.getState();

  const rootRef = useRef<HTMLDivElement>(null);
  const [panelWidth, setPanelWidth] = useState(0);
  const [storedTreeWidth, setStoredTreeWidth] = useState(DEFAULT_TREE_WIDTH);
  const [dragTreeWidth, setDragTreeWidth] = useState<number | null>(null);

  const [sortOrder, setSortOrder] = useState<FileSortOrder>("asc");
  const [showHidden, setShowHidden] = useState(false);

  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [rootLoading, setRootLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<WorkspaceFileEntry[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isComposing, setIsComposing] = useState(false);
  const imeGuard = useImeGuard();

  const [treeSelectedPath, setTreeSelectedPath] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<WorkspaceFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [compactTreeHidden, setCompactTreeHidden] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [previewMode, setPreviewMode] = useState(true);
  const previewModeByPathRef = useRef<Map<string, boolean>>(new Map());
  const [copiedPath, setCopiedPath] = useState(false);
  const [highlightLines, setHighlightLines] = useState<HighlightRange | null>(null);
  const [blameEnabledByPath, setBlameEnabledByPath] = useState<Record<string, boolean>>({});
  const [blameCacheByPath, setBlameCacheByPath] = useState<
    Record<string, { stamp: string | null; contentKey: string; ranges: GitBlameRange[] }>
  >({});
  const [blameLoadingPath, setBlameLoadingPath] = useState<string | null>(null);
  const [pendingHistoryRestore, setPendingHistoryRestore] = useState<{
    path: string;
    scrollTop?: number;
    selectionStartLine?: number;
    selectionEndLine?: number;
    selectionText?: string;
    seq: number;
  } | null>(null);
  const [treeScrollSeq, setTreeScrollSeq] = useState(0);

  const activeCwdRef = useRef(tab.cwd);
  activeCwdRef.current = tab.cwd;
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const selectedPathRef = useRef(selectedPath);
  selectedPathRef.current = selectedPath;
  const fileContentRef = useRef(fileContent);
  fileContentRef.current = fileContent;
  const fileErrorRef = useRef(fileError);
  fileErrorRef.current = fileError;
  const lastHandledRevealSeqRef = useRef(0);
  const lineHighlightSeqRef = useRef(0);
  const blameSeqRef = useRef(0);

  const treeGenRef = useRef(0);
  const dirLoadTrackerRef = useRef<DirLoadingTracker>(createDirLoadingTracker(0));
  const rootLoadingRef = useRef(false);
  const searchSeqRef = useRef(0);
  const fileSeqRef = useRef(0);
  const fileLoadingRef = useRef(false);
  const fileStampRef = useRef<{ path: string; stamp: string | null } | null>(null);
  const dirStampsRef = useRef<Map<string, string | null>>(new Map());
  const probingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Measure pane width for responsive split vs master-detail layout.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;

    const update = (w: number) => {
      const next = Math.round(w);
      if (next > 0) setPanelWidth(next);
    };

    update(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) update(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isWide = panelWidth >= WIDE_BREAKPOINT;
  const maxTreeWidth = Math.max(MIN_TREE_WIDTH, Math.min(520, panelWidth - 280));
  const effectiveTreeWidth = Math.min(dragTreeWidth ?? storedTreeWidth, maxTreeWidth);

  const loadDirectory = useCallback(
    async (relDir: string, gen: number, targetCwd: string, hidden: boolean) => {
      if (activeCwdRef.current !== targetCwd) return null;
      const token = beginDirLoad(dirLoadTrackerRef.current, relDir, gen);
      if (token === null) return null;
      setLoadingDirs((prev) => (prev[relDir] ? prev : { ...prev, [relDir]: true }));
      try {
        const entries = await bridge.listWorkspaceDir(targetCwd, relDir, hidden);
        if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return null;
        setDirEntries((prev) => ({ ...prev, [relDir]: entries }));
        if (relDir === "") setTreeError(null);
        return entries;
      } catch (err) {
        if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return null;
        const message = formatError(err);
        if (relDir === "") {
          setTreeError(message);
        } else {
          showToast(msg("读取目录失败：{error}", { error: message }), "error");
        }
        return null;
      } finally {
        if (finishDirLoad(dirLoadTrackerRef.current, relDir, token)) {
          setLoadingDirs((prev) => {
            if (!prev[relDir]) return prev;
            const next = { ...prev };
            delete next[relDir];
            return next;
          });
        }
      }
    },
    [showToast],
  );

  const resolveInitialPreviewMode = useCallback(
    (relPath: string, forceSource?: boolean, fromHistory?: boolean) => {
      const remembered = previewModeByPathRef.current.get(relPath);
      if (fromHistory && remembered !== undefined) return remembered;
      if (forceSource) return false;
      return remembered ?? true;
    },
    [],
  );

  const handleTogglePreviewMode = useCallback((next: boolean) => {
    setPreviewMode(next);
    if (next) {
      setHighlightLines(null);
    }
    const contentPath = fileContentRef.current?.path;
    const selPath = selectedPathRef.current;
    if (contentPath) {
      previewModeByPathRef.current.set(contentPath, next);
    }
    if (selPath) {
      previewModeByPathRef.current.set(selPath, next);
    }
  }, []);

  const loadFile = useCallback(
    async (
      relPath: string,
      opts?: { preserveExisting?: boolean; silent?: boolean; forceSource?: boolean; fromHistory?: boolean },
    ) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd) return;
      const seq = ++fileSeqRef.current;
      fileLoadingRef.current = true;
      if (!opts?.silent) {
        setFileLoading(true);
        setFileError(null);
      }
      if (!opts?.preserveExisting) {
        setFileContent(null);
        setPreviewMode(resolveInitialPreviewMode(relPath, opts?.forceSource, opts?.fromHistory));
        fileStampRef.current = null;
      } else if (opts?.forceSource && !opts?.fromHistory) {
        setPreviewMode(false);
      }

      try {
        const data = await bridge.readWorkspaceFile(targetCwd, relPath);
        if (fileSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        fileStampRef.current = { path: data.path, stamp: data.stamp ?? null };
        if (isSameFileContent(fileContentRef.current, data) && fileErrorRef.current === null) {
          return;
        }
        clearJavaLookups();
        setFileContent(data);
        setFileError(null);
      } catch (err) {
        if (fileSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        fileStampRef.current = { path: relPath, stamp: null };
        setFileError(formatError(err));
      } finally {
        if (fileSeqRef.current === seq && activeCwdRef.current === targetCwd) {
          fileLoadingRef.current = false;
          setFileLoading(false);
        }
      }
    },
    [],
  );

  const refreshTree = useCallback(
    async (opts?: { includeSelectedFile?: boolean }) => {
      const targetCwd = activeCwdRef.current;
      const hidden = showHiddenRef.current;
      const gen = ++treeGenRef.current;
      resetDirLoadingTracker(dirLoadTrackerRef.current, gen);
      setLoadingDirs({});
      if (!targetCwd) {
        setDirEntries({});
        setTreeError(null);
        setRootLoading(false);
        return;
      }

      rootLoadingRef.current = true;
      setRefreshing(true);
      setRootLoading(true);

      const expandedList = Object.keys(expandedDirsRef.current).filter(
        (dir) => expandedDirsRef.current[dir] && (hidden || !hasHiddenSegment(dir)),
      );
      if (!hidden) {
        setExpandedDirs((prev) => {
          let changed = false;
          const next: Record<string, boolean> = {};
          for (const [key, val] of Object.entries(prev)) {
            if (val && !hasHiddenSegment(key)) {
              next[key] = true;
            } else if (val) {
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }

      const rootEntriesPromise = bridge
        .listWorkspaceDir(targetCwd, "", hidden)
        .then((entries) => {
          if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
          setDirEntries((prev) => ({ ...prev, "": entries }));
          setTreeError(null);
        })
        .catch((err) => {
          if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
          setTreeError(formatError(err));
        })
        .finally(() => {
          rootLoadingRef.current = false;
        });

      const subPromises = expandedList.map((dir) =>
        bridge
          .listWorkspaceDir(targetCwd, dir, hidden)
          .then((entries) => {
            if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
            setDirEntries((prev) => ({ ...prev, [dir]: entries }));
          })
          .catch(() => {
            if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
            // Prune directories that no longer exist or became inaccessible.
            setExpandedDirs((prev) => {
              if (!prev[dir]) return prev;
              const next = { ...prev };
              delete next[dir];
              return next;
            });
          }),
      );

      const tasks: Promise<unknown>[] = [rootEntriesPromise, ...subPromises];
      if (opts?.includeSelectedFile && selectedPathRef.current) {
        tasks.push(loadFile(selectedPathRef.current, { preserveExisting: true }));
      }

      await Promise.all(tasks);
      if (treeGenRef.current === gen && activeCwdRef.current === targetCwd) {
        setRootLoading(false);
        setRefreshing(false);
      }
    },
    [loadFile],
  );

  // Reset state and load root when workspace cwd changes.
  const initializedCwd = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (initializedCwd.current === tab.cwd) return;
    initializedCwd.current = tab.cwd;
    const nextGen = ++treeGenRef.current;
    resetDirLoadingTracker(dirLoadTrackerRef.current, nextGen);
    searchSeqRef.current += 1;
    fileSeqRef.current += 1;
    fileLoadingRef.current = false;
    fileStampRef.current = null;
    dirStampsRef.current.clear();
    expandedDirsRef.current = {};
    selectedPathRef.current = null;
    setDirEntries({});
    setExpandedDirs({});
    setLoadingDirs({});
    setTreeError(null);
    setSearchQuery("");
    setSearchResults([]);
    setSearchLoading(false);
    setSearchError(null);
    setTreeSelectedPath(null);
    setSelectedPath(null);
    setFileContent(null);
    setFileLoading(false);
    setFileError(null);
    setCompactTreeHidden(false);
    previewModeByPathRef.current.clear();
    setPreviewMode(true);
    setHighlightLines(null);
    setBlameEnabledByPath({});
    setBlameCacheByPath({});
    setBlameLoadingPath(null);
    blameSeqRef.current += 1;

    if (tab.cwd) {
      void refreshTree();
    } else {
      setRootLoading(false);
      setRefreshing(false);
    }
  }, [tab.cwd, refreshTree]);

  // Reload tree when showHidden changes (skip initial mount handled by cwd effect).
  const prevShowHiddenRef = useRef(showHidden);
  useEffect(() => {
    if (prevShowHiddenRef.current === showHidden) return;
    prevShowHiddenRef.current = showHidden;
    if (tab.cwd) {
      void refreshTree();
    }
  }, [showHidden, tab.cwd, refreshTree]);

  // Refresh when a main-chat turn finishes so AI-created/edited files stay up to date.
  const prevTabIdRef = useRef(tab.id);
  const prevStatusRef = useRef(tab.chat.status);
  const turnEndCount = useMemo(
    () => tab.chat.items.filter((item) => item.kind === "turn_end").length,
    [tab.chat.items],
  );
  const prevTurnEndRef = useRef(turnEndCount);
  const pendingTurnRefreshRef = useRef(false);

  useEffect(() => {
    const prevTabId = prevTabIdRef.current;
    const prevStatus = prevStatusRef.current;
    const prevTurnEnd = prevTurnEndRef.current;
    prevTabIdRef.current = tab.id;
    prevStatusRef.current = tab.chat.status;
    prevTurnEndRef.current = turnEndCount;

    if (prevTabId !== tab.id) {
      pendingTurnRefreshRef.current = false;
      return;
    }

    const wasRunning = prevStatus === "running" || prevStatus === "starting";
    const isNowIdle = tab.chat.status !== "running" && tab.chat.status !== "starting";

    if ((wasRunning && isNowIdle) || turnEndCount > prevTurnEnd) {
      pendingTurnRefreshRef.current = true;
    }
    if (active && pendingTurnRefreshRef.current) {
      pendingTurnRefreshRef.current = false;
      clearJavaLookups();
      void refreshTree({ includeSelectedFile: true });
    }
  }, [tab.id, tab.chat.status, turnEndCount, refreshTree, active]);

  // Lightweight metadata-stamp probe (mtime + size + inode) for fast external/AI file updates.
  const probeWorkspaceChanges = useCallback(async () => {
    const targetCwd = activeCwdRef.current;
    if (!targetCwd || probingRef.current || !bridge.workspaceFileStamps) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

    probingRef.current = true;
    try {
      const currentPath = selectedPathRef.current;
      const watchFile = currentPath && !currentPath.startsWith("jdk:/") ? currentPath : null;
      const hidden = showHiddenRef.current;
      const watchedDirs = [
        "",
        ...Object.keys(expandedDirsRef.current).filter(
          (dir) => expandedDirsRef.current[dir] && (hidden || !hasHiddenSegment(dir)),
        ),
      ];
      const relPaths = watchFile ? [watchFile, ...watchedDirs] : watchedDirs;
      const stamps = await bridge.workspaceFileStamps(targetCwd, relPaths);
      if (activeCwdRef.current !== targetCwd) return;

      if (watchFile && selectedPathRef.current === watchFile && !fileLoadingRef.current) {
        const nextFileStamp = stamps[0] ?? null;
        const prev = fileStampRef.current;
        if (!prev || prev.path !== watchFile) {
          fileStampRef.current = { path: watchFile, stamp: nextFileStamp };
        } else if (prev.stamp !== nextFileStamp) {
          fileStampRef.current = { path: watchFile, stamp: nextFileStamp };
          void loadFile(watchFile, { preserveExisting: true, silent: true });
        }
      }

      const dirOffset = watchFile ? 1 : 0;
      const changedDirs: string[] = [];
      const watchedSet = new Set(watchedDirs);
      for (const cachedDir of Array.from(dirStampsRef.current.keys())) {
        if (!watchedSet.has(cachedDir)) dirStampsRef.current.delete(cachedDir);
      }
      for (let i = 0; i < watchedDirs.length; i += 1) {
        const dir = watchedDirs[i];
        const nextDirStamp = stamps[dirOffset + i] ?? null;
        if (dirStampsRef.current.has(dir) && dirStampsRef.current.get(dir) !== nextDirStamp) {
          changedDirs.push(dir);
        }
        dirStampsRef.current.set(dir, nextDirStamp);
      }

      if (changedDirs.length > 0) {
        const gen = treeGenRef.current;
        clearJavaLookups();
        await Promise.all(
          changedDirs.map((dir) =>
            bridge
              .listWorkspaceDir(targetCwd, dir, hidden)
              .then((entries) => {
                if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
                setDirEntries((prev) => ({ ...prev, [dir]: entries }));
                if (dir === "") setTreeError(null);
              })
              .catch(() => {
                if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
                if (dir !== "") {
                  setExpandedDirs((prev) => {
                    if (!prev[dir]) return prev;
                    const next = { ...prev };
                    delete next[dir];
                    return next;
                  });
                }
              }),
          ),
        );
      }
    } catch {
      // Ignore transient stat failures; next poll or manual refresh will recover.
    } finally {
      probingRef.current = false;
    }
  }, [loadFile]);

  useEffect(() => {
    if (!active || !tab.cwd) return;
    if (typeof window === "undefined" || typeof document === "undefined") return;

    void probeWorkspaceChanges();
    const timer = window.setInterval(() => {
      void probeWorkspaceChanges();
    }, FILE_POLL_INTERVAL_MS);
    const onFocus = () => {
      void probeWorkspaceChanges();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void probeWorkspaceChanges();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, tab.cwd, probeWorkspaceChanges]);

  // Debounced workspace file search (IME-safe).
  const trimmedSearch = searchQuery.trim();
  const isSearching = trimmedSearch.length > 0;

  const runSearch = useCallback(
    async (queryText: string, hidden: boolean) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd || !queryText) {
        setSearchResults([]);
        setSearchError(null);
        setSearchLoading(false);
        return;
      }

      const seq = ++searchSeqRef.current;
      setSearchLoading(true);
      setSearchError(null);
      try {
        const results = await bridge.searchWorkspaceFiles(targetCwd, queryText, hidden);
        if (searchSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        setSearchResults(results);
        setSearchError(null);
      } catch (err) {
        if (searchSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        setSearchResults([]);
        setSearchError(formatError(err));
      } finally {
        if (searchSeqRef.current === seq && activeCwdRef.current === targetCwd) {
          setSearchLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!tab.cwd || !trimmedSearch) {
      searchSeqRef.current += 1;
      setSearchResults([]);
      setSearchError(null);
      setSearchLoading(false);
      return;
    }
    if (isComposing) return;

    const timer = setTimeout(() => {
      void runSearch(trimmedSearch, showHidden);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [tab.cwd, trimmedSearch, showHidden, isComposing, runSearch]);

  const handleToggleDir = useCallback(
    (entry: WorkspaceFileEntry) => {
      const currentlyExpanded = expandedDirsRef.current[entry.path] === true;
      if (currentlyExpanded) {
        setExpandedDirs((prev) => {
          const next = { ...prev };
          delete next[entry.path];
          return next;
        });
        return;
      }

      setExpandedDirs((prev) => ({ ...prev, [entry.path]: true }));
      if (!tab.cwd) return;
      if (!dirEntries[entry.path]) {
        void loadDirectory(entry.path, treeGenRef.current, tab.cwd, showHiddenRef.current);
      } else {
        const targetCwd = tab.cwd;
        const gen = treeGenRef.current;
        void bridge
          .listWorkspaceDir(targetCwd, entry.path, showHiddenRef.current)
          .then((entries) => {
            if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
            setDirEntries((prev) => ({ ...prev, [entry.path]: entries }));
          })
          .catch(() => undefined);
      }
    },
    [dirEntries, loadDirectory, tab.cwd],
  );

  const handleSelectEntry = useCallback(
    (entry: WorkspaceFileEntry) => {
      if (entry.isDir) {
        if (isSearching) {
          setSearchQuery("");
          const dirsToOpen = [...ancestorDirPaths(entry.path), entry.path];
          setExpandedDirs((prev) => {
            const next = { ...prev };
            for (const dir of dirsToOpen) next[dir] = true;
            return next;
          });
          if (tab.cwd) {
            for (const dir of dirsToOpen) {
              if (!dirEntries[dir]) {
                void loadDirectory(dir, treeGenRef.current, tab.cwd, showHiddenRef.current);
              }
            }
          }
          return;
        }
        handleToggleDir(entry);
        return;
      }

      // Single-click only highlights the tree row; double-click opens a file tab.
      setTreeSelectedPath(entry.path);
    },
    [dirEntries, handleToggleDir, isSearching, loadDirectory, tab.cwd],
  );

  const revealFileInTree = useCallback(
    async (
      relPath: string,
      opts?: {
        line?: number;
        endLine?: number;
        openFile?: boolean;
        preloaded?: WorkspaceFileContent;
      },
    ) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd || !relPath) return;

      const rawNorm = relPath.replaceAll("\\", "/");
      const normalized =
        rawNorm.startsWith("jdk:/") || isExternalFilePath(rawNorm)
          ? rawNorm
          : rawNorm.replace(/^\.\/+/, "").replace(/^\/+/, "");
      if (!normalized) return;
      const virtual = normalized.startsWith("jdk:/") || isExternalFilePath(normalized);
      if (virtual && opts?.openFile === false) return;

      const needsHidden = !virtual && hasHiddenSegment(normalized);
      const effectiveHidden = needsHidden ? true : showHiddenRef.current;
      if (needsHidden && !showHiddenRef.current) {
        showHiddenRef.current = true;
        setShowHidden(true);
      }

      setSearchQuery("");
      if (!virtual) setTreeSelectedPath(normalized);
      const ancestors = virtual ? [] : ancestorDirPaths(normalized);
      const nextExpanded: Record<string, boolean> = { ...expandedDirsRef.current };
      for (const dir of ancestors) {
        nextExpanded[dir] = true;
      }
      expandedDirsRef.current = nextExpanded;
      setExpandedDirs(nextExpanded);

      if (opts?.openFile !== false) {
        selectedPathRef.current = normalized;
        setSelectedPath(normalized);
        if (opts?.line !== undefined && opts.line > 0) {
          const seq = ++lineHighlightSeqRef.current;
          const end =
            opts.endLine !== undefined && opts.endLine >= opts.line ? opts.endLine : opts.line;
          setHighlightLines({ start: opts.line, end, seq, ...(opts.preloaded ? { flash: true } : {}) });
        } else {
          setHighlightLines(null);
        }
        if (opts?.preloaded) {
          fileSeqRef.current += 1;
          fileLoadingRef.current = false;
          fileStampRef.current = {
            path: opts.preloaded.path,
            stamp: opts.preloaded.stamp ?? null,
          };
          setFileError(null);
          setFileLoading(false);
          const forceSource = !defaultPreviewModeForReveal({ line: opts.line });
          setPreviewMode(resolveInitialPreviewMode(normalized, forceSource));
          setFileContent(opts.preloaded);
        } else {
          const forceSource = !defaultPreviewModeForReveal({ line: opts?.line });
          void loadFile(normalized, {
            preserveExisting: fileContent?.path === normalized,
            forceSource,
          });
        }
      }

      if (virtual) return;
      const gen = treeGenRef.current;
      const dirsToLoad = rootLoadingRef.current && opts?.openFile !== false ? ancestors : ["", ...ancestors];
      await Promise.all(
        dirsToLoad.map((dir) => loadDirectory(dir, gen, targetCwd, effectiveHidden)),
      );
      if (activeCwdRef.current === targetCwd) {
        setTreeScrollSeq((prev) => prev + 1);
      }
    },
    [fileContent?.path, loadDirectory, loadFile, resolveInitialPreviewMode],
  );

  useLayoutEffect(() => {
    if (!fileRevealRequest) {
      if (selectedPathRef.current !== null) {
        lastHandledRevealSeqRef.current = 0;
        fileSeqRef.current += 1;
        fileLoadingRef.current = false;
        fileStampRef.current = null;
        selectedPathRef.current = null;
        setSelectedPath(null);
        setFileContent(null);
        setFileLoading(false);
        setFileError(null);
        setHighlightLines(null);
        setPendingHistoryRestore(null);
        setPreviewMode(true);
      }
      return;
    }
    if (!tab.cwd) return;
    if (fileRevealRequest.seq === lastHandledRevealSeqRef.current) return;
    lastHandledRevealSeqRef.current = fileRevealRequest.seq;
    const preloaded = takeFile(fileRevealRequest);
    const forceSource = !defaultPreviewModeForReveal(fileRevealRequest);
    const historyRestore = fileRevealRequest.fromHistory
      ? {
          path: fileRevealRequest.path,
          ...(fileRevealRequest.restoreScrollTop !== undefined
            ? { scrollTop: fileRevealRequest.restoreScrollTop }
            : {}),
          ...(fileRevealRequest.restoreSelectionStartLine !== undefined
            ? { selectionStartLine: fileRevealRequest.restoreSelectionStartLine }
            : {}),
          ...(fileRevealRequest.restoreSelectionEndLine !== undefined
            ? { selectionEndLine: fileRevealRequest.restoreSelectionEndLine }
            : {}),
          ...(fileRevealRequest.restoreSelectionText !== undefined
            ? { selectionText: fileRevealRequest.restoreSelectionText }
            : {}),
          seq: fileRevealRequest.seq,
        }
      : null;

    if (fileRevealRequest.fromTree) {
      const path = fileRevealRequest.path;
      selectedPathRef.current = path;
      setSelectedPath(path);
      if (!path.startsWith("jdk:/") && !isExternalFilePath(path)) {
        setTreeSelectedPath(path);
      }
      if (fileRevealRequest.line !== undefined && fileRevealRequest.line > 0) {
        const seq = ++lineHighlightSeqRef.current;
        const end =
          fileRevealRequest.endLine !== undefined && fileRevealRequest.endLine >= fileRevealRequest.line
            ? fileRevealRequest.endLine
            : fileRevealRequest.line;
        setHighlightLines({ start: fileRevealRequest.line, end, seq });
      } else {
        setHighlightLines(null);
      }
      setPendingHistoryRestore(historyRestore);
      void loadFile(path, {
        preserveExisting: fileContentRef.current?.path === path,
        forceSource,
        fromHistory: Boolean(fileRevealRequest.fromHistory),
      });
    } else {
      void revealFileInTree(fileRevealRequest.path, {
        line: fileRevealRequest.line,
        endLine: fileRevealRequest.endLine,
        openFile: true,
        ...(preloaded ? { preloaded } : {}),
      });
      if (forceSource && !fileRevealRequest.fromHistory) {
        setPreviewMode(false);
      }
      setPendingHistoryRestore(historyRestore);
    }
  }, [fileRevealRequest, tab.cwd, revealFileInTree, loadFile]);

  const loadBlame = useCallback(
    async (relPath: string, opts?: { silentError?: boolean }) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd || !bridge.gitFileBlame) return;
      const seq = ++blameSeqRef.current;
      setBlameLoadingPath(relPath);
      try {
        const ranges = await bridge.gitFileBlame(targetCwd, relPath);
        if (blameSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        const current = fileContentRef.current;
        const stamp = current?.path === relPath ? (current.stamp ?? null) : null;
        const contentKey =
          current?.path === relPath && current.content !== null
            ? `${current.size}:${current.content.length}`
            : "";
        setBlameCacheByPath((prev) => ({
          ...prev,
          [relPath]: { stamp, contentKey, ranges },
        }));
      } catch (err) {
        if (blameSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        setBlameEnabledByPath((prev) => ({ ...prev, [relPath]: false }));
        if (!opts?.silentError) {
          showToast(formatError(err), "warn");
        }
      } finally {
        if (blameSeqRef.current === seq && activeCwdRef.current === targetCwd) {
          setBlameLoadingPath((prev) => (prev === relPath ? null : prev));
        }
      }
    },
    [showToast],
  );

  const canBlame = Boolean(
    bridge.gitFileBlame &&
      tab.cwd &&
      selectedPath &&
      fileContent &&
      fileContent.path === selectedPath &&
      !fileContent.isBinary &&
      !fileContent.isImage &&
      !fileContent.truncated &&
      fileContent.content !== null &&
      fileContent.content.length > 0 &&
      !isExternalFilePath(selectedPath) &&
      !selectedPath.startsWith("jdk:/") &&
      !(getTextPreviewKind(fileContent) && previewMode),
  );

  const activeBlameOpen = Boolean(selectedPath && canBlame && blameEnabledByPath[selectedPath]);
  const activeBlameEntry = selectedPath ? blameCacheByPath[selectedPath] : undefined;
  const activeContentKey =
    fileContent && fileContent.content !== null
      ? `${fileContent.size}:${fileContent.content.length}`
      : "";

  useEffect(() => {
    if (!activeBlameOpen || !selectedPath || !fileContent || fileContent.path !== selectedPath) return;
    const cached = blameCacheByPath[selectedPath];
    const currentStamp = fileContent.stamp ?? null;
    if (cached && cached.stamp === currentStamp && cached.contentKey === activeContentKey) return;
    void loadBlame(selectedPath, { silentError: Boolean(cached) });
  }, [activeBlameOpen, activeContentKey, blameCacheByPath, fileContent, loadBlame, selectedPath]);

  const handleToggleBlame = useCallback(() => {
    if (!selectedPath || !canBlame) return;
    const next = !blameEnabledByPath[selectedPath];
    setBlameEnabledByPath((prev) => ({ ...prev, [selectedPath]: next }));
    if (next) {
      const cached = blameCacheByPath[selectedPath];
      const currentStamp = fileContent?.path === selectedPath ? (fileContent.stamp ?? null) : null;
      if (!cached || cached.stamp !== currentStamp || cached.contentKey !== activeContentKey) {
        void loadBlame(selectedPath);
      }
    }
  }, [activeContentKey, blameCacheByPath, blameEnabledByPath, canBlame, fileContent, loadBlame, selectedPath]);

  const handleRefreshBlame = useCallback(() => {
    if (!selectedPath || !canBlame) return;
    void loadBlame(selectedPath);
  }, [canBlame, loadBlame, selectedPath]);

  const handleLocateSelected = useCallback(() => {
    const target = selectedPath ?? treeSelectedPath;
    if (!target) return;
    void revealFileInTree(target, { openFile: false });
  }, [selectedPath, treeSelectedPath, revealFileInTree]);

  const handleSelectLine = useCallback((line: number) => {
    const seq = ++lineHighlightSeqRef.current;
    setHighlightLines((prev) =>
      prev && prev.start === line && prev.end === line ? null : { start: line, end: line, seq },
    );
  }, []);

  const handleJumpToLine = useCallback((line: number) => {
    const seq = ++lineHighlightSeqRef.current;
    setHighlightLines({ start: line, end: line, seq, flash: true });
  }, []);

  const handleRefresh = useCallback(() => {
    clearJavaLookups();
    void refreshTree({ includeSelectedFile: true });
    if (selectedPath && blameEnabledByPath[selectedPath] && canBlame) {
      void loadBlame(selectedPath);
    }
    if (trimmedSearch && tab.cwd) {
      void runSearch(trimmedSearch, showHiddenRef.current);
    }
  }, [blameEnabledByPath, canBlame, loadBlame, refreshTree, runSearch, selectedPath, tab.cwd, trimmedSearch]);

  const handleCopyPath = useCallback(async () => {
    const rawPath = fileContent?.path ?? selectedPath;
    if (!rawPath) return;
    const pathToCopy = stripExternalFilePrefix(rawPath);
    const ok = await writeClipboardText(pathToCopy);
    if (ok) {
      setCopiedPath(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedPath(false), 1400);
      showToast(msg("已复制 {path}", { path: pathToCopy }), "info");
    } else {
      showToast(msg("复制路径失败"), "error");
    }
  }, [fileContent?.path, selectedPath, showToast]);

  const handleRevealCurrentFileInFinder = useCallback(async () => {
    const targetCwd = activeCwdRef.current;
    const targetPath = fileContent?.path ?? selectedPath;
    if (!targetCwd || !targetPath || !bridge.revealInFinder) return;
    try {
      await bridge.revealInFinder(targetCwd, targetPath);
    } catch (err) {
      showToast(msg("无法在 Finder 中打开：{error}", { error: formatError(err) }), "error");
    }
  }, [fileContent?.path, selectedPath, showToast]);

  const handleOpenEntryInTab = useCallback(
    (entry: WorkspaceFileEntry) => {
      if (entry.isDir) return;
      setTreeSelectedPath(entry.path);
      void useApp.getState().openFileInWorkbench(entry.path, {
        tabId: tab.id,
        rightTabId: workbenchTabId,
        knownRelative: true,
        fromTree: true,
      });
    },
    [tab.id, workbenchTabId],
  );

  const handleRevealInFinder = useCallback(
    async (entry: WorkspaceFileEntry) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd || !bridge.revealInFinder) return;
      try {
        await bridge.revealInFinder(targetCwd, entry.path);
      } catch (err) {
        showToast(msg("无法在 Finder 中打开：{error}", { error: formatError(err) }), "error");
      }
    },
    [showToast],
  );

  const handleCopyEntryPath = useCallback(
    async (entry: WorkspaceFileEntry, kind: "relative" | "absolute") => {
      const targetCwd = activeCwdRef.current;
      const pathToCopy =
        kind === "absolute" && targetCwd
          ? joinAbsoluteWorkspacePath(targetCwd, entry.path)
          : entry.path;
      const ok = await writeClipboardText(pathToCopy);
      if (ok) {
        showToast(msg("已复制 {path}", { path: pathToCopy }), "info");
      } else {
        showToast(msg("复制路径失败"), "error");
      }
    },
    [showToast],
  );

  const nodes = useMemo(
    () => buildVisibleTreeNodes(dirEntries, expandedDirs, loadingDirs, sortOrder),
    [dirEntries, expandedDirs, loadingDirs, sortOrder],
  );

  const expandedCount = useMemo(
    () => Object.values(expandedDirs).filter(Boolean).length,
    [expandedDirs],
  );

  const openFileTabs = useMemo(
    () =>
      fileTabs && fileTabs.length > 0
        ? fileTabs
        : fileRevealRequest
          ? [{ path: fileRevealRequest.path }]
          : [],
    [fileRevealRequest, fileTabs],
  );

  const fileStripTabs = useMemo<StripTab[]>(() => {
    if (openFileTabs.length === 0) return [];
    const labels = buildFileTabLabels(openFileTabs.map((f) => f.path));
    return openFileTabs.map((file) => {
      const info = labels.get(file.path) ?? { label: file.path };
      const fullPath = stripExternalFilePrefix(file.path);
      return {
        id: file.path,
        label: info.label,
        secondaryLabel: info.secondaryLabel,
        title: fullPath,
        icon: (
          <FileEntryIcon
            entry={{
              name: info.label,
              path: file.path,
              isDir: false,
              size: null,
              isHidden: info.label.startsWith("."),
            }}
          />
        ),
        onSelect: () => useApp.getState().selectFileTab(tab.id, file.path),
        onClose: () => useApp.getState().closeFileTab(tab.id, file.path),
      };
    });
  }, [openFileTabs, tab.id]);

  const showCompactTree = !compactTreeHidden || selectedPath === null;

  const treePanel = (
    <FileTreePanel
      cwd={tab.cwd}
      isWide={isWide}
      treeWidth={effectiveTreeWidth}
      sortOrder={sortOrder}
      showHidden={showHidden}
      searchQuery={searchQuery}
      isSearching={isSearching}
      searchLoading={searchLoading}
      searchError={searchError}
      searchResults={searchResults}
      rootLoading={rootLoading}
      treeError={treeError}
      nodes={nodes}
      expandedCount={expandedCount}
      selectedPath={treeSelectedPath}
      activeFilePath={selectedPath}
      refreshing={refreshing}
      onToggleSort={() => setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))}
      onToggleHidden={() => setShowHidden((prev) => !prev)}
      onCollapseAll={() => setExpandedDirs({})}
      onLocateSelected={handleLocateSelected}
      onRefresh={handleRefresh}
      treeScrollSeq={treeScrollSeq}
      onSearchChange={setSearchQuery}
      onSearchClear={() => setSearchQuery("")}
      onCompositionStart={() => {
        imeGuard.onCompositionStart();
        setIsComposing(true);
      }}
      onCompositionEnd={() => {
        imeGuard.onCompositionEnd();
        setIsComposing(false);
      }}
      isImeEvent={imeGuard.isImeEvent}
      onSelectEntry={handleSelectEntry}
      onOpenEntryInTab={handleOpenEntryInTab}
      onRevealInFinder={(entry) => void handleRevealInFinder(entry)}
      onCopyEntryPath={(entry, kind) => void handleCopyEntryPath(entry, kind)}
      onStartResize={
        isWide
          ? (event) =>
              startColumnDrag(event, {
                startWidth: effectiveTreeWidth,
                direction: 1,
                min: MIN_TREE_WIDTH,
                max: maxTreeWidth,
                onChange: (w) => setDragTreeWidth(w),
                onEnd: (w, _overshoot, moved) => {
                  setDragTreeWidth(null);
                  if (moved) setStoredTreeWidth(w);
                },
              })
          : undefined
      }
      onResetTreeWidth={() => setStoredTreeWidth(DEFAULT_TREE_WIDTH)}
    />
  );

  const viewerPanel = (
    <FileViewerPanel
      selectedPath={selectedPath}
      fileContent={fileContent}
      loading={fileLoading}
      error={fileError}
      wrapLines={wrapLines}
      markdownPreview={previewMode}
      previewMode={previewMode}
      copiedPath={copiedPath}
      highlightLines={highlightLines}
      treeVisible={showCompactTree}
      cwd={tab.cwd}
      tabId={tab.id}
      rightTabId={workbenchTabId}
      pendingHistoryRestore={pendingHistoryRestore}
      onHistoryRestoreApplied={(seq) => {
        setPendingHistoryRestore((prev) => (prev?.seq === seq ? null : prev));
      }}
      active={active}
      onToggleTree={!isWide ? () => setCompactTreeHidden((prev) => !prev) : undefined}
      onOpenFullscreen={!isWide && !fullscreen ? onRequestFullscreen : undefined}
      onToggleWrap={() => setWrapLines((prev) => !prev)}
      onToggleMarkdownPreview={handleTogglePreviewMode}
      onTogglePreview={handleTogglePreviewMode}
      onCopyPath={() => void handleCopyPath()}
      onRevealInFinder={bridge.revealInFinder ? () => void handleRevealCurrentFileInFinder() : undefined}
      onSelectLine={handleSelectLine}
      onJumpToLine={handleJumpToLine}
      onRetry={selectedPath ? () => void loadFile(selectedPath) : undefined}
      blameOpen={activeBlameOpen}
      blameLoading={Boolean(selectedPath && blameLoadingPath === selectedPath)}
      blameRanges={activeBlameEntry?.ranges ?? null}
      canBlame={canBlame}
      onToggleBlame={handleToggleBlame}
      onRefreshBlame={handleRefreshBlame}
    />
  );

  return (
    <div ref={rootRef} data-find-scope="files" className={`flex h-full min-h-0 min-w-0 flex-1 bg-canvas ${isWide ? "" : "flex-col"}`}>
      <div className={isWide ? "contents" : showCompactTree
        ? "flex h-[40%] min-h-36 max-h-64 shrink-0 flex-col border-b border-line"
        : "hidden"}>
        {treePanel}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
        {fileStripTabs.length > 0 && (
          <div className="flex h-10 shrink-0 items-center border-b border-line bg-canvas px-2">
            <TabStrip
              label={msg("文件标签")}
              tabs={fileStripTabs}
              activeId={selectedPath ?? fileRevealRequest?.path ?? undefined}
              onMove={(id, over) => useApp.getState().moveFileTab(tab.id, id, over)}
              files
            />
          </div>
        )}
        {viewerPanel}
      </div>
    </div>
  );
}
