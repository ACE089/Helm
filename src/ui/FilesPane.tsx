import { memo, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { SelectionThumb } from "./SelectionMotion";
import {
  useApp,
  notifyWorkspaceFileScrollChanged,
  registerFileViewerSnapshot,
  type FileRevealRequest,
  type TabState,
} from "../app-store";
import { bridge } from "../bridge";
import type { GitBlameRange, GitDiffHunk, GitFileStatus, WorkspaceFileContent, WorkspaceFileEntry } from "../bridge/types";
import {
  normalizeWorkspaceRelPath,
  useWorkspaceGitFileStatuses,
} from "../git/file-statuses";
import {
  applyRevertHunk,
  computeFileGutterMarkers,
  draftGutterMarkers,
  gutterBaseLines,
  type FileGutterMarker,
  resolveRepoForWorkspaceFile,
  type FileGutterDiffModel,
} from "../git/hunk-revert";
import { formatDisplayPath } from "../git/path-format";
import type { PersistedOpenFileTab } from "../persistence";
import { startColumnDrag } from "./column-drag";
import { useWorkbenchLayout } from "./use-workbench-layout";
import { formatCodeRefText, type CodeRefData } from "../chat/composer-model";
import { CodeRefChipIcon } from "./CodeRefChip";
import { joinAbsoluteFilePath, resolveFileCodeRefContext } from "./code-ref-context";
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
  IconUndo,
  IconVideo,
  IconWrapText,
  IconX,
} from "./Icons";
import {
  CODE_VIRTUAL_OVERSCAN,
  CODE_VIRTUAL_SSR_COUNT,
  CODE_VIRTUAL_STEP,
  CODE_VIRTUAL_THRESHOLD,
  CodeEditorSurface,
  type CodeEditorSurfaceHandle,
  type CodeFindHighlights,
  type CursorStatus,
} from "./CodeEditorSurface";
import { buildLineStarts, lineColToOffset, offsetToLineCol } from "./code-editor-decorations";
import {
  applyLineEnding,
  applyReplaceAll,
  applyReplaceMatch,
  detectIndentStyle,
  detectLineEnding,
  normalizeToLf,
} from "./code-editor-engine";
import { TabStrip, type StripTab } from "./TabStrip";
import {
  alignBlameLineMap,
  blameCellBackground,
  buildBlameLineMap,
  buildFileTabLabels,
  formatBlameDateTime,
  type BlameLineEntry,
} from "./file-blame";
import { Markdown } from "./Markdown";
import {
  activeRightPaneFlags,
  getLastPointerFindScope,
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
  EMPTY_FIND_MATCHES,
  findMatches,
  textRangeInElement,
} from "./file-navigation";
import { takeFile } from "./file-preload";
import { registerFileDraftGuard, syncDirtyPathsForRightTab } from "./file-draft-registry";
import { reloadDiskThenClearDraft } from "./file-draft-reload";
import {
  displayVirtualFilePath,
  isExternalFilePath,
  isJdkFilePath,
  isVirtualDependencyPath,
  parseJarFilePath,
} from "./file-path-resolver";
import { matchShortcut } from "./shortcuts";
import {
  highlightCodeLines,
  highlightCodeLinesAsync,
  highlightCodeSlice,
  highlightContainerClass,
  resolveHighlightLanguage,
  shouldUseProgressiveHighlight,
} from "./syntax-highlight";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  gitStatusFileNameClass,
  gitStatusLabel,
  isTestFilePath,
} from "./ReviewVisuals";
import {
  computeMaxLineChars,
  fileViewStateStore,
  fileViewerCache,
  prepareCachedFileText,
  resolveCachedHighlightedLines,
} from "./file-viewer-cache";
import { computeScrollTopForIndex, computeVirtualRange } from "./virtual-list";
import { useCodeNavigation } from "./use-code-navigation";
import { msg, useUiLanguage } from "../locale";
import "./file-viewer.css";

export interface HighlightRange {
  column?: number;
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

const MIN_VIEWER_WIDTH = 280;
const DEFAULT_TREE_WIDTH = 260;
const MIN_TREE_WIDTH = 180;
const TREE_ROW_HEIGHT = 26;
const TREE_VIRTUAL_THRESHOLD = 150;
const TREE_VIRTUAL_OVERSCAN = 24;
const TREE_VIRTUAL_STEP = 12;
const TREE_VIRTUAL_SSR_COUNT = 120;
const DEFAULT_CODE_LINE_HEIGHT = 22;
const DEFAULT_ESTIMATED_VIEWPORT_HEIGHT = 560;
const CODE_PADDING_TOP = 8;
const SCROLL_NOTIFY_IDLE_MS = 600;
const EDIT_HIGHLIGHT_DEBOUNCE_MS = 180;
const SEARCH_DEBOUNCE_MS = 180;
const FILE_POLL_INTERVAL_MS = 1000;
const MAX_BLAME_CACHE_ENTRIES = 6;
const MAX_CACHED_COLLAPSED_DIRS = 120;
const MAX_PREVIEW_MODE_ENTRIES = 64;
const CONTEXT_MENU_WIDTH = 176;
const CONTEXT_MENU_ITEM_HEIGHT = 32;
const CONTEXT_MENU_MARGIN = 8;
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

interface FileDraft {
  text: string;
  baseText: string;
  eol: "\r\n" | "\n";
  baseStamp: string | null;
  dirty: boolean;
  externalConflict: boolean;
  saving?: boolean;
}

export function editFileDraft(
  existing: FileDraft | undefined, raw: string, stamp: string | null, text: string,
): FileDraft | undefined {
  const base = existing ?? {
    baseText: normalizeToLf(raw), eol: detectLineEnding(raw), baseStamp: stamp,
    externalConflict: false, saving: false,
  };
  const dirty = text !== base.baseText;
  // An undo during a write can become dirty again once that write succeeds.
  if (!dirty && !base.externalConflict && !base.saving) return undefined;
  return { ...base, text, dirty };
}

export function finishFileSave(
  current: FileDraft | undefined, savedText: string, stamp: string | null,
): FileDraft | undefined {
  if (!current || current.text === savedText) return undefined;
  return {
    ...current, baseText: savedText, baseStamp: stamp, dirty: true,
    externalConflict: false, saving: false,
  };
}

function treeIndentGuideStyle(depth: number, paddingLeft: number): CSSProperties {
  if (depth <= 0) return { paddingLeft: `${paddingLeft}px` };
  return {
    paddingLeft: `${paddingLeft}px`,
    backgroundImage:
      "repeating-linear-gradient(to right, transparent 0px, transparent 13px, color-mix(in srgb, var(--line) 70%, transparent) 13px, color-mix(in srgb, var(--line) 70%, transparent) 14px)",
    backgroundPosition: "2px 0",
    backgroundSize: `${depth * 14}px 100%`,
    backgroundRepeat: "no-repeat",
  };
}

function isFileConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? (err as { code?: unknown }).code : undefined;
  return code === "file_conflict" || code === "conflict";
}

/** Return true if a workspace file or directory belongs to a test scope (IDEA Tests color). */
export function isTestEntryPath(entryPath: string, isDir: boolean): boolean {
  const normalized = entryPath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return false;
  return isTestFilePath(isDir ? `${normalized}/_` : normalized);
}

function readCodeLineHeight(el: HTMLElement | null): number {
  if (!el || typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return DEFAULT_CODE_LINE_HEIGHT;
  }
  const raw = getComputedStyle(el).getPropertyValue("--code-line-height").trim();
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CODE_LINE_HEIGHT;
}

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

const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const dirSortCache = new WeakMap<WorkspaceFileEntry[], Map<FileSortOrder, WorkspaceFileEntry[]>>();
const searchSortCache = new WeakMap<WorkspaceFileEntry[], Map<FileSortOrder, WorkspaceFileEntry[]>>();

function compareNames(a: string, b: string, sortOrder: FileSortOrder): number {
  const dir = sortOrder === "asc" ? 1 : -1;
  const cmp = NAME_COLLATOR.compare(a, b);
  if (cmp !== 0) return cmp * dir;
  if (a === b) return 0;
  return (a < b ? -1 : 1) * dir;
}

function cachedSortedEntries(
  entries: WorkspaceFileEntry[],
  sortOrder: FileSortOrder,
  cache: WeakMap<WorkspaceFileEntry[], Map<FileSortOrder, WorkspaceFileEntry[]>>,
  pickName: (entry: WorkspaceFileEntry) => string,
): WorkspaceFileEntry[] {
  if (entries.length <= 1) return entries;
  const existing = cache.get(entries)?.get(sortOrder);
  if (existing) return existing;
  const sorted = [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return compareNames(pickName(a), pickName(b), sortOrder);
  });
  let byOrder = cache.get(entries);
  if (!byOrder) {
    byOrder = new Map();
    cache.set(entries, byOrder);
  }
  byOrder.set(sortOrder, sorted);
  return sorted;
}

/** Sort directory entries with directories grouped first and names ordered by `sortOrder`. */
export function sortWorkspaceEntries(
  entries: WorkspaceFileEntry[],
  sortOrder: FileSortOrder,
): WorkspaceFileEntry[] {
  return cachedSortedEntries(entries, sortOrder, dirSortCache, (entry) => entry.name);
}

/** Sort flat search results with directories first and relative paths ordered by `sortOrder`. */
export function sortSearchEntries(
  entries: WorkspaceFileEntry[],
  sortOrder: FileSortOrder,
): WorkspaceFileEntry[] {
  return cachedSortedEntries(entries, sortOrder, searchSortCache, (entry) => entry.path);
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
/** Compute exact selection offsets plus line/text fields from a textarea selection. */
export function computeEditorSelectionSnapshot(text: string, start: number, end: number) {
  const selStart = Math.max(0, Math.min(text.length, Math.min(start, end)));
  const selEnd = Math.max(selStart, Math.min(text.length, Math.max(start, end)));
  if (selStart === selEnd) return null;
  const starts = buildLineStarts(text);
  const s = offsetToLineCol(starts, selStart);
  const e = offsetToLineCol(starts, selEnd);
  return {
    selectionStartLine: s.line,
    selectionEndLine: e.line,
    selectionText: text.slice(selStart, selEnd),
    selectionStartOffset: selStart,
    selectionEndOffset: selEnd,
  };
}

/** Return only reveal ancestor directories not already cached (and root only when not already loading). */
export function uncachedRevealDirs(
  ancestors: readonly string[],
  dirEntries: Record<string, WorkspaceFileEntry[]>,
  rootLoading: boolean,
): string[] {
  return ["", ...ancestors].filter((dir) => {
    if (dir === "" && rootLoading) return false;
    return !(dir in dirEntries);
  });
}

/** Parse Go-to-Line input such as `42`, `:42`, `42:10`, or `42,10` into 1-based line and optional 0-based col. */
export function parseGoToLineInput(
  raw: string,
  totalLines: number,
): { line: number; col?: number } | null {
  if (totalLines <= 0) return null;
  const trimmed = raw.trim().replace(/^:/, "");
  if (!trimmed) return null;
  const match = /^(\d+)(?:[:,](\d+))?$/.exec(trimmed);
  if (!match) return null;
  const parsedLine = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsedLine) || parsedLine <= 0) return null;
  const line = Math.max(1, Math.min(totalLines, parsedLine));
  if (match[2] !== undefined) {
    const parsedCol = Number.parseInt(match[2], 10);
    if (Number.isFinite(parsedCol) && parsedCol >= 1) {
      return { line, col: parsedCol - 1 };
    }
  }
  return { line };
}

/**
 * Compute the effective initial scrollTop synchronously during render so switching files,
 * restoring history, or Cmd+Click jumping to a target line renders the target virtual slice
 * on frame 0 without a double-render or wasted viewport highlight pass.
 */
export function resolveEffectiveCodeScrollTop(opts: {
  filePath: string | null;
  selectedPath: string | null;
  prevRenderedPath: string | null;
  codeScrollTop: number;
  savedScrollTop?: number;
  wrapLines: boolean;
  totalLines: number;
  rowHeight: number;
  viewportHeight: number;
  pendingHistoryRestore?: { path: string; scrollTop?: number; seq: number } | null;
  lastHistoryRestoreSeq: number;
  highlightLines?: HighlightRange | null;
  lastConsumedHighlight: HighlightRange | null;
}): number {
  const { filePath } = opts;
  if (!filePath || opts.wrapLines || opts.totalLines <= 0) return 0;

  if (
    opts.pendingHistoryRestore &&
    opts.pendingHistoryRestore.path === filePath &&
    opts.pendingHistoryRestore.scrollTop !== undefined &&
    opts.pendingHistoryRestore.seq !== opts.lastHistoryRestoreSeq
  ) {
    return Math.max(0, opts.pendingHistoryRestore.scrollTop);
  }

  if (
    opts.highlightLines &&
    filePath === opts.selectedPath &&
    opts.highlightLines !== opts.lastConsumedHighlight
  ) {
    return computeScrollTopForIndex({
      index: opts.highlightLines.start - 1,
      itemHeight: opts.rowHeight,
      viewportHeight: opts.viewportHeight > 0 ? opts.viewportHeight : DEFAULT_ESTIMATED_VIEWPORT_HEIGHT,
      totalCount: opts.totalLines,
      align: "center",
      paddingTop: CODE_PADDING_TOP,
    });
  }

  if (opts.prevRenderedPath !== filePath) {
    return opts.savedScrollTop !== undefined && Number.isFinite(opts.savedScrollTop)
      ? Math.max(0, opts.savedScrollTop)
      : 0;
  }

  return opts.codeScrollTop;
}

/**
 * Guard File Viewer window-level shortcuts so they never hijack text editing in other panes
 * (e.g. Chat Composer or Commit Message textareas) or override user-remapped global shortcuts.
 */
export function shouldHandleFileViewerShortcut(opts: {
  kind: "nav-history" | "find-step" | "go-to-line";
  insideViewer: boolean;
  inViewerInput: boolean;
  outsideEditable: boolean;
  findScopeIsFiles: boolean;
  matchesGlobalShortcut: boolean;
}): boolean {
  if (opts.matchesGlobalShortcut) return false;
  if (opts.outsideEditable) return false;
  if (opts.kind === "nav-history") {
    if (opts.inViewerInput) return false;
    return opts.insideViewer || opts.findScopeIsFiles;
  }
  return opts.insideViewer || opts.findScopeIsFiles;
}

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

/** Determine whether the file tree is visible and whether collapsing it is available. */
export function resolveFileTreeVisibility(opts: {
  isWide: boolean;
  treeHidden: boolean;
  hasSelectedFile: boolean;
}): { isTreeVisible: boolean; canCollapseTree: boolean } {
  const canCollapseTree = opts.isWide || opts.hasSelectedFile;
  return {
    isTreeVisible: !canCollapseTree || !opts.treeHidden,
    canCollapseTree,
  };
}

export type TreeScrollAction =
  | { kind: "defer" }
  | { kind: "locate"; seq: number; nodeIndex: number }
  | { kind: "restore"; scrollTop: number }
  | { kind: "noop" };

/** Decide how the file tree scroller should respond to visibility changes and locate requests. */
export function resolveTreeScrollAction(opts: {
  visible: boolean;
  viewportHeight: number;
  isSearching: boolean;
  wasVisible: boolean;
  savedScrollTop: number;
  treeScrollSeq: number;
  lastConsumedSeq: number;
  selectedPath: string | null;
  targetNodeIndex: number;
}): TreeScrollAction {
  if (!opts.visible || opts.viewportHeight <= 0 || opts.isSearching) {
    return { kind: "defer" };
  }
  const hasPendingLocate =
    opts.treeScrollSeq > 0 && opts.lastConsumedSeq !== opts.treeScrollSeq;
  if (hasPendingLocate && opts.selectedPath) {
    if (opts.targetNodeIndex >= 0) {
      return { kind: "locate", seq: opts.treeScrollSeq, nodeIndex: opts.targetNodeIndex };
    }
    if (!opts.wasVisible && opts.savedScrollTop > 0) {
      return { kind: "restore", scrollTop: opts.savedScrollTop };
    }
    return { kind: "defer" };
  }
  if (!opts.wasVisible && opts.savedScrollTop > 0) {
    return { kind: "restore", scrollTop: opts.savedScrollTop };
  }
  return { kind: "noop" };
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
    (a.stamp ?? null) === (b.stamp ?? null) &&
    (a.originLabel ?? null) === (b.originLabel ?? null) &&
    Boolean(a.isDecompiled) === Boolean(b.isDecompiled)
  );
}

function updateDirEntriesBounded(
  prev: Record<string, WorkspaceFileEntry[]>,
  relDir: string,
  entries: WorkspaceFileEntry[],
  expandedDirs: Readonly<Record<string, boolean>>,
): Record<string, WorkspaceFileEntry[]> {
  const next: Record<string, WorkspaceFileEntry[]> = { ...prev, [relDir]: entries };
  const keys = Object.keys(next);
  let remaining = keys.length;
  if (remaining <= MAX_CACHED_COLLAPSED_DIRS) return next;
  for (const key of keys) {
    if (key === "" || key === relDir || expandedDirs[key]) continue;
    delete next[key];
    remaining -= 1;
    if (remaining <= MAX_CACHED_COLLAPSED_DIRS) break;
  }
  return next;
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
  return <FileTypeBadge fileName={entry.name} inline className="shrink-0 !mr-0" />;
}

interface FileTreeRowProps {
  node: VisibleTreeNode;
  selected: boolean;
  contextMenuActive: boolean;
  fileStatus?: GitFileStatus;
  dirStatus?: GitFileStatus;
  onSelectEntry: (entry: WorkspaceFileEntry) => void;
  onOpenEntryInTab?: (entry: WorkspaceFileEntry) => void;
  onOpenContextMenu: (event: ReactMouseEvent, entry: WorkspaceFileEntry) => void;
}

const FileTreeRow = memo(function FileTreeRow({
  node,
  selected,
  contextMenuActive,
  fileStatus,
  dirStatus,
  onSelectEntry,
  onOpenEntryInTab,
  onOpenContextMenu,
}: FileTreeRowProps) {
  if (node.kind === "empty") {
    const isTest = isTestEntryPath(node.parentPath, true);
    return (
      <div
        style={treeIndentGuideStyle(node.depth, 8 + node.depth * 14 + 20)}
        className={`relative flex h-[26px] items-center text-[11.5px] italic text-subtle ${
          isTest ? "file-tree-row-test rounded-md" : ""
        }`}
      >
        <span className="truncate">{msg("空文件夹")}</span>
      </div>
    );
  }

  const { entry, depth, isExpanded, isLoading } = node;
  const isTest = isTestEntryPath(entry.path, entry.isDir);
  const rowTitle = entry.isDir
    ? dirStatus
      ? `${entry.path} · ${gitStatusLabel(dirStatus)}`
      : entry.path
    : fileStatus
      ? msg("{path}（双击在新标签打开）", {
          path: `${entry.path} · ${gitStatusLabel(fileStatus)}`,
        })
      : msg("{path}（双击在新标签打开）", { path: entry.path });

  return (
    <button
      type="button"
      role="treeitem"
      data-tree-path={entry.path}
      data-active={selected ? "true" : undefined}
      data-focused={contextMenuActive ? "true" : undefined}
      aria-level={depth + 1}
      aria-expanded={entry.isDir ? isExpanded : undefined}
      aria-selected={selected}
      title={rowTitle}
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
      onContextMenu={(event) => onOpenContextMenu(event, entry)}
      style={treeIndentGuideStyle(depth, 8 + depth * 14)}
      className={`relative flex h-[26px] w-full items-center gap-1.5 rounded-md pr-2 text-left transition-colors ${
        isTest ? "file-tree-row-test " : ""
      }${
        selected
          ? isTest
            ? "text-ink-strong"
            : "bg-active text-ink-strong"
          : contextMenuActive
            ? isTest
              ? "text-ink"
              : "bg-hover text-ink"
            : isTest
              ? "text-ink"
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
      <span
        className={`min-w-0 flex-1 truncate text-ui ${
          !entry.isDir && fileStatus ? gitStatusFileNameClass(fileStatus) : ""
        }`}
      >
        {entry.name}
      </span>
      {entry.isDir && dirStatus && (
        <span
          aria-label={gitStatusLabel(dirStatus)}
          title={gitStatusLabel(dirStatus)}
          className={`h-1.5 w-1.5 shrink-0 rounded-full git-dir-dot-${dirStatus}`}
        />
      )}
    </button>
  );
});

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
  gitFileStatuses?: Readonly<Record<string, GitFileStatus>>;
  gitDirStatuses?: Readonly<Record<string, GitFileStatus>>;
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
  onCollapseTree?: () => void;
  visible?: boolean;
  treeControlsId?: string;
  collapseButtonRef?: RefObject<HTMLButtonElement | null>;
}

export const FileTreePanel = memo(function FileTreePanel({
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
  gitFileStatuses,
  gitDirStatuses,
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
  onCollapseTree,
  visible = true,
  treeControlsId,
  collapseButtonRef,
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
  const [treeScrollTop, setTreeScrollTop] = useState(0);
  const [treeViewportHeight, setTreeViewportHeight] = useState(0);
  const treeViewportHeightRef = useRef(0);
  treeViewportHeightRef.current = treeViewportHeight;
  const nodesLengthRef = useRef(nodes.length);
  nodesLengthRef.current = nodes.length;
  const treeScrollRafRef = useRef<number | null>(null);
  const savedScrollTopRef = useRef(0);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const prevVisibleRef = useRef(visible);

  const treeVirtualRange = useMemo(
    () =>
      computeVirtualRange({
        scrollTop: treeScrollTop,
        viewportHeight: treeViewportHeight,
        totalCount: nodes.length,
        itemHeight: TREE_ROW_HEIGHT,
        threshold: TREE_VIRTUAL_THRESHOLD,
        overscan: TREE_VIRTUAL_OVERSCAN,
        step: TREE_VIRTUAL_STEP,
        ssrCount: TREE_VIRTUAL_SSR_COUNT,
      }),
    [nodes.length, treeScrollTop, treeViewportHeight],
  );
  const treeRangeRef = useRef(treeVirtualRange);
  treeRangeRef.current = treeVirtualRange;

  useLayoutEffect(() => {
    savedScrollTopRef.current = 0;
    const el = treeContainerRef.current;
    if (el) el.scrollTop = 0;
    setTreeScrollTop(0);
  }, [cwd]);

  useLayoutEffect(() => {
    if (!visible) {
      if (treeScrollRafRef.current !== null) {
        cancelAnimationFrame(treeScrollRafRef.current);
        treeScrollRafRef.current = null;
      }
      return;
    }
    const el = treeContainerRef.current;
    if (!el) return;
    const measure = () => {
      if (!visibleRef.current) return;
      const h = Math.round(el.clientHeight);
      if (h > 0) {
        treeViewportHeightRef.current = h;
        setTreeViewportHeight((prev) => (prev === h ? prev : h));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [cwd, isSearching, visible]);

  useEffect(() => {
    return () => {
      if (treeScrollRafRef.current !== null) {
        cancelAnimationFrame(treeScrollRafRef.current);
        treeScrollRafRef.current = null;
      }
    };
  }, []);

  const handleTreeScroll = useCallback(() => {
    if (!visibleRef.current) return;
    const currentEl = treeContainerRef.current;
    if (!currentEl || currentEl.clientHeight <= 0) return;
    savedScrollTopRef.current = currentEl.scrollTop;
    if (treeScrollRafRef.current !== null) return;
    treeScrollRafRef.current = requestAnimationFrame(() => {
      treeScrollRafRef.current = null;
      if (!visibleRef.current) return;
      const el = treeContainerRef.current;
      if (!el || el.clientHeight <= 0) return;
      const nextScrollTop = el.scrollTop;
      savedScrollTopRef.current = nextScrollTop;
      const next = computeVirtualRange({
        scrollTop: nextScrollTop,
        viewportHeight: treeViewportHeightRef.current || el.clientHeight,
        totalCount: nodesLengthRef.current,
        itemHeight: TREE_ROW_HEIGHT,
        threshold: TREE_VIRTUAL_THRESHOLD,
        overscan: TREE_VIRTUAL_OVERSCAN,
        step: TREE_VIRTUAL_STEP,
        ssrCount: TREE_VIRTUAL_SSR_COUNT,
      });
      const prev = treeRangeRef.current;
      if (
        prev.virtualized !== next.virtualized ||
        prev.startIndex !== next.startIndex ||
        prev.endIndex !== next.endIndex
      ) {
        setTreeScrollTop(nextScrollTop);
      }
    });
  }, []);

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
    if (!visible) {
      prevVisibleRef.current = false;
      return;
    }
    const container = treeContainerRef.current;
    if (!container) return;
    const viewportHeight = Math.round(container.clientHeight);
    const targetNodeIndex =
      selectedPath && !isSearching
        ? nodes.findIndex((n) => n.kind === "entry" && n.entry.path === selectedPath)
        : -1;
    const action = resolveTreeScrollAction({
      visible,
      viewportHeight,
      isSearching,
      wasVisible: prevVisibleRef.current,
      savedScrollTop: savedScrollTopRef.current,
      treeScrollSeq: treeScrollSeq ?? 0,
      lastConsumedSeq: lastTreeScroll.current,
      selectedPath,
      targetNodeIndex,
    });
    if (viewportHeight > 0 && !isSearching) {
      prevVisibleRef.current = true;
    }
    if (action.kind === "locate") {
      if (treeVirtualRange.virtualized) {
        const targetTop = computeScrollTopForIndex({
          index: action.nodeIndex,
          itemHeight: TREE_ROW_HEIGHT,
          viewportHeight,
          totalCount: nodes.length,
          align: "center",
          paddingTop: 6,
        });
        lastTreeScroll.current = action.seq;
        container.scrollTop = targetTop;
        savedScrollTopRef.current = targetTop;
        setTreeScrollTop(targetTop);
        return;
      }
      const target = Array.from(container.querySelectorAll<HTMLElement>("[data-tree-path]")).find(
        (el) => el.dataset.treePath === selectedPath,
      );
      if (!target) return;
      lastTreeScroll.current = action.seq;
      target.scrollIntoView({ block: "center", behavior: "instant", inline: "nearest" });
      savedScrollTopRef.current = container.scrollTop;
      return;
    }
    if (action.kind === "restore") {
      if (container.scrollTop !== action.scrollTop) {
        container.scrollTop = action.scrollTop;
      }
      if (treeVirtualRange.virtualized) {
        setTreeScrollTop((prev) => (prev === action.scrollTop ? prev : action.scrollTop));
      }
    }
  }, [
    visible,
    treeScrollSeq,
    selectedPath,
    isSearching,
    nodes,
    treeVirtualRange.virtualized,
    treeViewportHeight,
  ]);

  return (
    <div
      style={isWide ? { width: treeWidth } : undefined}
      className={`relative flex min-h-0 flex-col bg-canvas ${
        isWide ? "max-w-full shrink-0 border-r border-line" : "flex-1"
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
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={onToggleSort}
            title={
              sortOrder === "asc"
                ? msg("按名称升序（A-Z），点击切换降序")
                : msg("按名称降序（Z-A），点击切换升序")
            }
            aria-label={msg("切换文件排序")}
            className="inline-flex h-6 min-w-0 items-center gap-1 rounded-md px-1.5 text-ui-sm font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <span className="truncate">{msg("名称")}</span>
            <IconChevronDown
              size={12}
              className={`shrink-0 transition-transform ${sortOrder === "desc" ? "rotate-180" : ""}`}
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
            {onCollapseTree && (
              <button
                ref={collapseButtonRef}
                type="button"
                onClick={onCollapseTree}
                title={msg("收起文件树")}
                aria-label={msg("收起文件树")}
                aria-expanded={visible}
                aria-controls={treeControlsId}
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconFolderTree size={13.5} />
              </button>
            )}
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
      <div
        ref={treeContainerRef}
        onScroll={isSearching ? undefined : handleTreeScroll}
        className="file-tree-scroller min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
      >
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
                const normPath = normalizeWorkspaceRelPath(entry.path);
                const fileStatus = !entry.isDir ? gitFileStatuses?.[normPath] : undefined;
                const dirStatus = entry.isDir ? gitDirStatuses?.[normPath] : undefined;
                const isTest = isTestEntryPath(entry.path, entry.isDir);
                const contextActive = contextMenu?.entry.path === entry.path;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-active={selected ? "true" : undefined}
                    data-focused={contextActive ? "true" : undefined}
                    title={
                      entry.isDir
                        ? dirStatus
                          ? `${entry.path} · ${gitStatusLabel(dirStatus)}`
                          : entry.path
                        : fileStatus
                          ? msg("{path}（双击在新标签打开）", {
                              path: `${entry.path} · ${gitStatusLabel(fileStatus)}`,
                            })
                          : msg("{path}（双击在新标签打开）", { path: entry.path })
                    }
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
                      isTest ? "file-tree-row-test " : ""
                    }${
                      selected
                        ? isTest
                          ? "text-ink-strong"
                          : "bg-active text-ink-strong"
                        : contextActive
                          ? isTest
                            ? "text-ink"
                            : "bg-hover text-ink"
                          : isTest
                            ? "text-ink"
                            : "text-ink hover:bg-hover"
                    } ${entry.isHidden ? "opacity-75" : ""}`}
                  >
                    <FileEntryIcon entry={entry} />
                    <div className="min-w-0 flex-1">
                      <div
                        className={`truncate text-ui font-medium ${
                          fileStatus ? gitStatusFileNameClass(fileStatus) : "text-ink"
                        }`}
                      >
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
                    {entry.isDir && dirStatus && (
                      <span
                        aria-label={gitStatusLabel(dirStatus)}
                        title={gitStatusLabel(dirStatus)}
                        className={`h-1.5 w-1.5 shrink-0 rounded-full git-dir-dot-${dirStatus}`}
                      />
                    )}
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
          <div role="tree" aria-label={msg("工作区文件树")} className="flex flex-col">
            {treeVirtualRange.topSpacerPx > 0 && (
              <div aria-hidden="true" style={{ height: treeVirtualRange.topSpacerPx }} />
            )}
            {nodes
              .slice(treeVirtualRange.startIndex, treeVirtualRange.endIndex)
              .map((node) => {
                if (node.kind === "empty") {
                  return (
                    <FileTreeRow
                      key={`empty:${node.parentPath}`}
                      node={node}
                      selected={false}
                      contextMenuActive={false}
                      onSelectEntry={onSelectEntry}
                      onOpenEntryInTab={onOpenEntryInTab}
                      onOpenContextMenu={openContextMenu}
                    />
                  );
                }
                const normPath = normalizeWorkspaceRelPath(node.entry.path);
                const fileStatus = !node.entry.isDir ? gitFileStatuses?.[normPath] : undefined;
                const dirStatus = node.entry.isDir ? gitDirStatuses?.[normPath] : undefined;
                const selected = !node.entry.isDir && selectedPath === node.entry.path;
                const contextActive = contextMenu?.entry.path === node.entry.path;
                return (
                  <FileTreeRow
                    key={node.entry.path}
                    node={node}
                    selected={selected}
                    contextMenuActive={contextActive}
                    fileStatus={fileStatus}
                    dirStatus={dirStatus}
                    onSelectEntry={onSelectEntry}
                    onOpenEntryInTab={onOpenEntryInTab}
                    onOpenContextMenu={openContextMenu}
                  />
                );
              })}
            {treeVirtualRange.bottomSpacerPx > 0 && (
              <div aria-hidden="true" style={{ height: treeVirtualRange.bottomSpacerPx }} />
            )}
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
});

export interface FileViewerPanelProps {
  selectedPath: string | null;
  fileContent: WorkspaceFileContent | null;
  fileGitStatus?: GitFileStatus | null;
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
    selectionStartOffset?: number;
    selectionEndOffset?: number;
    seq: number;
  } | null;
  onHistoryRestoreApplied?: (seq: number) => void;
  active?: boolean;
  onToggleTree?: () => void;
  treeControlsId?: string;
  restoreTreeButtonRef?: RefObject<HTMLButtonElement | null>;
  onOpenFullscreen?: () => void;
  onToggleWrap: () => void;
  onToggleMarkdownPreview: (preview: boolean) => void;
  onTogglePreview?: (preview: boolean) => void;
  onCopyPath: () => void;
  onRevealInFinder?: () => void;
  onSelectLine?: (line: number) => void;
  onJumpToLine?: (line: number) => void;
  onDismissJumpHighlight?: () => void;
  onRetry?: () => void;
  blameOpen?: boolean;
  blameLoading?: boolean;
  blameRanges?: GitBlameRange[] | null;
  canBlame?: boolean;
  onToggleBlame?: () => void;
  onRefreshBlame?: () => void;
  draftText?: string;
  draftEol?: "\r\n" | "\n";
  dirty?: boolean;
  saving?: boolean;
  resolvingConflict?: boolean;
  externalConflict?: boolean;
  onDraftChange?: (nextText: string) => void;
  onSave?: (force?: boolean) => void;
  onDiscardDraft?: () => void;
  onReloadFromDisk?: () => void;
  gutterDiffModel?: FileGutterDiffModel | null;
  onOpenFileDiff?: () => void;
}

export const FileViewerPanel = memo(function FileViewerPanel({
  selectedPath,
  fileContent,
  fileGitStatus = null,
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
  treeControlsId,
  restoreTreeButtonRef,
  onOpenFullscreen,
  onToggleWrap,
  onToggleMarkdownPreview,
  onTogglePreview,
  onCopyPath,
  onRevealInFinder,
  onSelectLine,
  onJumpToLine,
  onDismissJumpHighlight,
  onRetry,
  blameOpen = false,
  blameLoading = false,
  blameRanges = null,
  canBlame = false,
  onToggleBlame,
  onRefreshBlame,
  draftText,
  draftEol,
  dirty = false,
  saving = false,
  resolvingConflict = false,
  externalConflict = false,
  onDraftChange,
  onSave,
  onDiscardDraft,
  onReloadFromDisk,
  gutterDiffModel = null,
  onOpenFileDiff,
}: FileViewerPanelProps) {
  const effectivePreviewMode = previewMode ?? markdownPreview;
  const handleTogglePreview = onTogglePreview ?? onToggleMarkdownPreview;
  const uiLang = useUiLanguage();
  const codeContainerRef = useRef<HTMLDivElement>(null);
  const codeSelectionRef = useRef<HTMLPreElement>(null);
  const editorSurfaceRef = useRef<CodeEditorSurfaceHandle>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const goToLineInputRef = useRef<HTMLInputElement>(null);
  const goToLinePopoverRef = useRef<HTMLDivElement>(null);
  const codeContextMenuRef = useRef<HTMLDivElement>(null);
  const blamePopoverRef = useRef<HTMLDivElement>(null);
  const findImeGuard = useImeGuard();
  const goToLineImeGuard = useImeGuard();
  const [findOpen, setFindOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findWholeWord, setFindWholeWord] = useState(false);
  const [replaceQuery, setReplaceQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [goToLineOpen, setGoToLineOpen] = useState(false);
  const [goToLineInput, setGoToLineInput] = useState("");
  const [cursorStatus, setCursorStatus] = useState<CursorStatus | null>(null);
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
    codeRef: CodeRefData | null;
  } | null>(null);
  const deferredFindQuery = useDeferredValue(findQuery);
  const isTransitioningFile = Boolean(
    loading && fileContent && selectedPath && fileContent.path !== selectedPath,
  );
  const effectiveDraftText = isTransitioningFile ? undefined : draftText;
  const rawDisplayPath = isTransitioningFile ? (selectedPath ?? "") : (fileContent?.path ?? selectedPath ?? "");
  const isExternal = isExternalFilePath(rawDisplayPath);
  const isVirtualDep = isVirtualDependencyPath(rawDisplayPath);
  const parsedJar = isVirtualDep ? parseJarFilePath(rawDisplayPath) : null;
  const displayPath = displayVirtualFilePath(rawDisplayPath);
  const originLabel =
    fileContent?.originLabel ?? parsedJar?.jarName ?? (isJdkFilePath(rawDisplayPath) ? "JDK" : null);
  const isDecompiled = Boolean(fileContent?.isDecompiled);
  const showDependencyBadge = Boolean(isVirtualDep || originLabel);
  const breadcrumbs = useMemo(() => splitBreadcrumbs(displayPath), [displayPath]);
  const previewKind = fileContent ? getTextPreviewKind(fileContent) : null;
  const isTextPreviewActive = Boolean(previewKind && effectivePreviewMode);
  const activePreviewText = effectiveDraftText ?? fileContent?.content ?? "";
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
    if (effectiveDraftText !== undefined) return buildSvgDataUrl(effectiveDraftText);
    if (fileContent.truncated && stampedMediaUrl) return stampedMediaUrl;
    return buildSvgDataUrl(activePreviewText) ?? stampedMediaUrl;
  }, [activePreviewText, effectiveDraftText, fileContent, previewKind, stampedMediaUrl]);
  const parsedCsv = useMemo(() => {
    if (!fileContent || previewKind !== "csv" || !isTextPreviewActive || fileContent.content === null) {
      return null;
    }
    return parseDelimitedTable(
      activePreviewText,
      isTsvFile(fileContent) ? "\t" : ",",
      undefined,
      effectiveDraftText === undefined && fileContent.truncated,
    );
  }, [activePreviewText, effectiveDraftText, fileContent, isTextPreviewActive, previewKind]);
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
  const cachedEntry = useMemo(() => {
    if (!cwd || !fileContent) return undefined;
    const entry = fileViewerCache.get(cwd, fileContent.path);
    if (!entry) return undefined;
    const stamp = fileContent.stamp ?? null;
    if (entry.stamp !== stamp || !isSameFileContent(entry.content, fileContent)) {
      return undefined;
    }
    return entry;
  }, [cwd, fileContent]);

  const isEditable = Boolean(
    !isTransitioningFile &&
      onDraftChange &&
      bridge.writeWorkspaceFile &&
      fileContent &&
      !isExternal &&
      !isVirtualDep &&
      !originLabel &&
      !isDecompiled &&
      !fileContent.isBinary &&
      !fileContent.isImage &&
      !fileContent.truncated &&
      fileContent.content !== null &&
      !isTextPreviewActive,
  );

  const preparedBase = useMemo(() => {
    if (!fileContent || fileContent.content === null) return null;
    return prepareCachedFileText(fileContent, cachedEntry?.lines);
  }, [cachedEntry?.lines, fileContent]);

  const activeEditorText = effectiveDraftText !== undefined ? effectiveDraftText : (preparedBase?.normalizedText ?? "");
  const activeEol = draftEol ?? preparedBase?.eol ?? "\n";
  const isUsingDraft = effectiveDraftText !== undefined;

  const codeLines = useMemo(() => {
    if (!fileContent || fileContent.content === null) return [];
    if (isUsingDraft) return activeEditorText.split("\n");
    if (isEditable && preparedBase) return preparedBase.editableLines;
    if (fileContent.content.length === 0) return isEditable ? [""] : [];
    if (cachedEntry) return cachedEntry.lines;
    return splitCodeLines(fileContent.content);
  }, [activeEditorText, cachedEntry, fileContent, isEditable, isUsingDraft, preparedBase]);

  const baseEditorLines = useMemo(() => {
    if (!fileContent || fileContent.content === null || !preparedBase) return [];
    if (!isUsingDraft) return codeLines;
    if (isEditable) return preparedBase.editableLines;
    if (preparedBase.normalizedText.length === 0) return [];
    return splitCodeLines(preparedBase.normalizedText);
  }, [codeLines, fileContent, isEditable, isUsingDraft, preparedBase]);

  const maxLineChars = useMemo(() => {
    if (codeLines.length === 0) return 0;
    if (!isUsingDraft && cachedEntry) return cachedEntry.maxLineChars;
    return computeMaxLineChars(codeLines);
  }, [cachedEntry, codeLines, isUsingDraft]);

  const [codeScrollTop, setCodeScrollTop] = useState(0);
  const [codeViewportHeight, setCodeViewportHeight] = useState(0);
  const [rowHeight, setRowHeight] = useState(DEFAULT_CODE_LINE_HEIGHT);
  const codeViewportHeightRef = useRef(0);
  codeViewportHeightRef.current = codeViewportHeight;
  const rowHeightRef = useRef(DEFAULT_CODE_LINE_HEIGHT);
  rowHeightRef.current = rowHeight;
  const codeLinesLenRef = useRef(codeLines.length);
  codeLinesLenRef.current = codeLines.length;
  const wrapLinesRef = useRef(wrapLines);
  wrapLinesRef.current = wrapLines;
  const scrollRafRef = useRef<number | null>(null);
  const scrollNotifyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const virtualSelectAllRef = useRef(false);
  const suppressSelectionClearRef = useRef(false);
  const pendingSelectionRestoreRef = useRef<{
    path: string;
    startLine: number;
    endLine: number;
    selectionText: string;
  } | null>(null);

  const editorFileKey = fileContent
    ? `${tabId ?? ""}:${rightTabId ?? ""}:${cwd ?? ""}:${fileContent.path}`
    : null;
  const savedViewScrollTop = editorFileKey ? fileViewStateStore.peek(editorFileKey)?.scrollTop : undefined;

  const prevCodePathRef = useRef<string | null>(fileContent?.path ?? null);
  const lastHighlight = useRef<HighlightRange | null>(null);
  const lastHistoryRestoreSeqRef = useRef(0);

  const effectiveCodeScrollTop = resolveEffectiveCodeScrollTop({
    filePath: fileContent?.path ?? null,
    selectedPath,
    prevRenderedPath: prevCodePathRef.current,
    codeScrollTop,
    savedScrollTop: savedViewScrollTop,
    wrapLines,
    totalLines: codeLines.length,
    rowHeight,
    viewportHeight: codeViewportHeight,
    pendingHistoryRestore,
    lastHistoryRestoreSeq: lastHistoryRestoreSeqRef.current,
    highlightLines,
    lastConsumedHighlight: lastHighlight.current,
  });

  const virtualRange = useMemo(
    () =>
      wrapLines
        ? {
            virtualized: false,
            startIndex: 0,
            endIndex: codeLines.length,
            topSpacerPx: 0,
            bottomSpacerPx: 0,
            totalHeightPx: codeLines.length * rowHeight,
          }
        : computeVirtualRange({
            scrollTop: effectiveCodeScrollTop,
            viewportHeight: codeViewportHeight,
            totalCount: codeLines.length,
            itemHeight: rowHeight,
            threshold: CODE_VIRTUAL_THRESHOLD,
            overscan: CODE_VIRTUAL_OVERSCAN,
            step: CODE_VIRTUAL_STEP,
            ssrCount: CODE_VIRTUAL_SSR_COUNT,
          }),
    [codeLines.length, codeViewportHeight, effectiveCodeScrollTop, rowHeight, wrapLines],
  );
  const virtualRangeRef = useRef(virtualRange);
  virtualRangeRef.current = virtualRange;

  const hasCodeSurface = Boolean(
    fileContent &&
      !hasRasterImage &&
      !binaryMediaKind &&
      !(fileContent.isImage && fileContent.isBinary) &&
      !fileContent.isBinary &&
      fileContent.content !== null &&
      !isTextPreviewActive &&
      (codeLines.length > 0 || isEditable),
  );

  useLayoutEffect(() => {
    if (!hasCodeSurface) return;
    const container = codeContainerRef.current;
    if (!container) return;
    const measure = () => {
      const nextHeight = Math.round(container.clientHeight);
      if (nextHeight > 0) {
        setCodeViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
      const nextLineHeight = readCodeLineHeight(container);
      setRowHeight((prev) => (prev === nextLineHeight ? prev : nextLineHeight));
    };
    measure();
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    resizeObserver?.observe(container);
    const mutationObserver =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(measure)
        : null;
    if (mutationObserver && document.documentElement) {
      mutationObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "data-theme"],
      });
    }
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [hasCodeSurface, wrapLines]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      if (scrollNotifyTimerRef.current !== null) {
        clearTimeout(scrollNotifyTimerRef.current);
        scrollNotifyTimerRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    const nextPath = fileContent?.path ?? null;
    if (prevCodePathRef.current === nextPath) return;
    prevCodePathRef.current = nextPath;
    virtualSelectAllRef.current = false;
    pendingSelectionRestoreRef.current = null;
    if (
      pendingHistoryRestore &&
      pendingHistoryRestore.path === nextPath &&
      pendingHistoryRestore.scrollTop !== undefined &&
      pendingHistoryRestore.seq !== lastHistoryRestoreSeqRef.current
    ) {
      return;
    }
    if (
      highlightLines &&
      nextPath &&
      nextPath === selectedPath &&
      highlightLines !== lastHighlight.current
    ) {
      return;
    }
    const fallbackScrollTop =
      editorFileKey ? Math.max(0, fileViewStateStore.peek(editorFileKey)?.scrollTop ?? 0) : 0;
    const container = codeContainerRef.current;
    if (container && Math.abs(container.scrollTop - fallbackScrollTop) > 0.5) {
      container.scrollTop = fallbackScrollTop;
    }
    setCodeScrollTop((prev) => (Math.abs(prev - fallbackScrollTop) > 0.5 ? fallbackScrollTop : prev));
  }, [editorFileKey, fileContent?.path, highlightLines, pendingHistoryRestore, selectedPath]);

  const useProgressive = Boolean(
    active &&
      !isTextPreviewActive &&
      fileContent &&
      codeLines.length > 0 &&
      shouldUseProgressiveHighlight(codeLines, activeEditorText.length),
  );
  const cachedCompleteHighlights = !isUsingDraft
    ? resolveCachedHighlightedLines(cachedEntry, codeLines)
    : null;

  const syncHighlightedLines = useMemo(() => {
    if (!active || isTextPreviewActive || !fileContent || codeLines.length === 0) return null;
    if (isUsingDraft) return null;
    if (cachedCompleteHighlights) return cachedCompleteHighlights;
    if (useProgressive) return null;
    return highlightCodeLines(codeLines, {
      language: fileContent.language,
      filePath: fileContent.path,
    });
  }, [
    active,
    cachedCompleteHighlights,
    codeLines,
    fileContent,
    isTextPreviewActive,
    isUsingDraft,
    useProgressive,
  ]);

  useEffect(() => {
    if (!cwd || !fileContent || !syncHighlightedLines || cachedCompleteHighlights || isUsingDraft) return;
    fileViewerCache.updateHighlightedLines(
      cwd,
      fileContent.path,
      fileContent.stamp ?? null,
      syncHighlightedLines,
      true,
    );
  }, [cachedCompleteHighlights, cwd, fileContent, isUsingDraft, syncHighlightedLines]);

  const [asyncHighlight, setAsyncHighlight] = useState<{
    file: WorkspaceFileContent;
    lines: string[] | null;
  } | null>(null);

  useEffect(() => {
    if (!useProgressive || isUsingDraft || !fileContent || codeLines.length === 0 || cachedCompleteHighlights) {
      setAsyncHighlight((prev) => (prev ? null : prev));
      return;
    }
    const controller = new AbortController();
    setAsyncHighlight((prev) => (prev?.file === fileContent ? prev : null));
    const targetCwd = cwd;
    const targetPath = fileContent.path;
    const targetStamp = fileContent.stamp ?? null;
    void highlightCodeLinesAsync(codeLines, {
      language: fileContent.language,
      filePath: fileContent.path,
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setAsyncHighlight({ file: fileContent, lines: result });
      if (targetCwd && result) {
        fileViewerCache.updateHighlightedLines(targetCwd, targetPath, targetStamp, result, true);
      }
    });
    return () => {
      controller.abort();
    };
  }, [cachedCompleteHighlights, codeLines, cwd, fileContent, isUsingDraft, useProgressive]);

  const baseHighlightedLines =
    syncHighlightedLines ?? (asyncHighlight?.file === fileContent ? asyncHighlight?.lines ?? null : null);

  // Keep rendered text synchronized even when a paste, replace or undo changes many rows.
  const [draftHighlighted, setDraftHighlighted] = useState<{
    source: string[];
    lines: string[] | null;
  } | null>(null);
  const previousHighlight = useRef<{ source: string[]; lines: string[]; path: string } | null>(null);

  useEffect(() => {
    if (!isUsingDraft || !active || isTextPreviewActive || !fileContent || codeLines.length === 0) {
      setDraftHighlighted((prev) => (prev ? null : prev));
      return;
    }
    const targetPath = fileContent.path;
    const targetLang = fileContent.language;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      if (shouldUseProgressiveHighlight(codeLines, activeEditorText.length)) {
        void highlightCodeLinesAsync(codeLines, {
          language: targetLang,
          filePath: targetPath,
          signal: controller.signal,
        }).then((result) => {
          if (!controller.signal.aborted) {
            setDraftHighlighted({ source: codeLines, lines: result });
          }
        });
      } else {
        const result = highlightCodeLines(codeLines, {
          language: targetLang,
          filePath: targetPath,
        });
        if (!controller.signal.aborted) {
          setDraftHighlighted({ source: codeLines, lines: result });
        }
      }
    }, EDIT_HIGHLIGHT_DEBOUNCE_MS);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, activeEditorText.length, codeLines, fileContent, isTextPreviewActive, isUsingDraft]);

  const fullHighlightedLines = useMemo(() => {
    if (!isUsingDraft) return baseHighlightedLines;
    if (draftHighlighted?.source === codeLines) return draftHighlighted.lines;
    const prev = previousHighlight.current;
    if (!prev || prev.path !== fileContent?.path || prev.source.length !== codeLines.length) return null;
    let first = 0;
    while (first < codeLines.length && prev.source[first] === codeLines[first]) first++;
    if (first === codeLines.length) return prev.lines;
    let end = codeLines.length;
    while (end > first && prev.source[end - 1] === codeLines[end - 1]) end--;
    // Large changes fall back to viewport highlighting until the full pass finishes.
    if (end - first > 32) return null;
    const patch = highlightCodeSlice(codeLines, first, end, {
      language: fileContent.language, filePath: fileContent.path,
    });
    if (!patch) return null;
    const lines = prev.lines.slice();
    for (const [i, html] of patch) lines[i] = html;
    return lines;
  }, [baseHighlightedLines, codeLines, draftHighlighted, fileContent, isUsingDraft]);

  useLayoutEffect(() => {
    previousHighlight.current = fileContent && fullHighlightedLines
      ? { path: fileContent.path, source: codeLines, lines: fullHighlightedLines }
      : null;
  }, [codeLines, fileContent, fullHighlightedLines]);

  const viewportHighlightSlice = useMemo(() => {
    if (
      isTextPreviewActive ||
      fullHighlightedLines ||
      !fileContent ||
      codeLines.length === 0 ||
      (!useProgressive && !isUsingDraft)
    ) {
      return null;
    }
    const sliceStart = wrapLines ? 0 : Math.max(0, virtualRange.startIndex - 20);
    const sliceEnd = wrapLines
      ? Math.min(codeLines.length, 200)
      : Math.min(codeLines.length, virtualRange.endIndex + 20);
    return highlightCodeSlice(codeLines, sliceStart, sliceEnd, {
      language: fileContent.language,
      filePath: fileContent.path,
    });
  }, [
    codeLines,
    fileContent,
    fullHighlightedLines,
    isTextPreviewActive,
    isUsingDraft,
    useProgressive,
    virtualRange.endIndex,
    virtualRange.startIndex,
    wrapLines,
  ]);

  const handleEditorTextChange = useCallback(
    (nextText: string) => {
      onDraftChange?.(nextText);
    },
    [onDraftChange],
  );

  const applySelectionRestore = useCallback(
    (container: HTMLElement, startLine: number, endLine: number, selectionText: string): boolean => {
      try {
        const startEl = container.querySelector<HTMLElement>(`[data-code-line="${startLine}"]`);
        const endEl = container.querySelector<HTMLElement>(`[data-code-line="${endLine}"]`);
        if (!startEl || !endEl) return false;
        const selection = window.getSelection();
        if (!selection) return true;
        const range = document.createRange();
        if (startLine === endLine) {
          const lineText = startEl.textContent ?? "";
          const idx = lineText.indexOf(selectionText);
          const subRange =
            idx >= 0 ? textRangeInElement(startEl, idx, idx + selectionText.length) : null;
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
        return true;
      } catch {
        // Ignore selection restore errors if file contents changed on disk.
        return true;
      }
    },
    [],
  );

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
    if (!wrapLines) {
      lastHighlight.current = highlightLines;
      const vh = container.clientHeight || codeViewportHeightRef.current;
      const targetScrollTop = computeScrollTopForIndex({
        index: highlightLines.start - 1,
        itemHeight: rowHeightRef.current,
        viewportHeight: vh,
        totalCount: codeLines.length,
        align: "center",
        paddingTop: CODE_PADDING_TOP,
      });
      if (Math.abs(container.scrollTop - targetScrollTop) > 0.5) {
        container.scrollTop = targetScrollTop;
      }
      setCodeScrollTop((prev) => (Math.abs(prev - targetScrollTop) > 0.5 ? targetScrollTop : prev));
      return;
    }
    const lineEl = container.querySelector<HTMLElement>(
      `[data-line-number="${highlightLines.start}"]`,
    );
    if (!lineEl) return;
    lastHighlight.current = highlightLines;
    const box = container.getBoundingClientRect();
    const rect = lineEl.getBoundingClientRect();
    const targetScrollTop = Math.max(
      0,
      container.scrollTop + (rect.top - box.top) - Math.max(0, (container.clientHeight - rect.height) / 2),
    );
    container.scrollTop = targetScrollTop;
  }, [
    codeLines.length,
    highlightLines,
    fileContent,
    selectedPath,
    isTextPreviewActive,
    pendingHistoryRestore,
    wrapLines,
  ]);

  useLayoutEffect(() => {
    if (!pendingHistoryRestore || !fileContent || loading) return;
    if (pendingHistoryRestore.seq === lastHistoryRestoreSeqRef.current) return;
    if (fileContent.path !== pendingHistoryRestore.path) return;
    if (isTextPreviewActive) return;
    const container = codeContainerRef.current;
    if (!container) return;
    lastHistoryRestoreSeqRef.current = pendingHistoryRestore.seq;
    const selStartOff = pendingHistoryRestore.selectionStartOffset;
    const selEndOff = pendingHistoryRestore.selectionEndOffset;
    const hasOffsetSelection = selStartOff !== undefined && selEndOff !== undefined;
    if (selStartOff !== undefined && selEndOff !== undefined) {
      editorSurfaceRef.current?.setSelectionRange(selStartOff, selEndOff, false);
    }
    if (pendingHistoryRestore.scrollTop !== undefined) {
      container.scrollTop = pendingHistoryRestore.scrollTop;
      setCodeScrollTop(pendingHistoryRestore.scrollTop);
    }
    if (!hasOffsetSelection && pendingHistoryRestore.selectionText && pendingHistoryRestore.selectionStartLine) {
      const startLine = pendingHistoryRestore.selectionStartLine;
      const endLine = pendingHistoryRestore.selectionEndLine ?? startLine;
      const applied = applySelectionRestore(
        container,
        startLine,
        endLine,
        pendingHistoryRestore.selectionText,
      );
      if (!applied && !wrapLines && virtualRange.virtualized) {
        pendingSelectionRestoreRef.current = {
          path: fileContent.path,
          startLine,
          endLine,
          selectionText: pendingHistoryRestore.selectionText,
        };
      }
    }
    onHistoryRestoreApplied?.(pendingHistoryRestore.seq);
  }, [
    applySelectionRestore,
    fileContent,
    isTextPreviewActive,
    loading,
    onHistoryRestoreApplied,
    pendingHistoryRestore,
    virtualRange.virtualized,
    wrapLines,
  ]);

  useLayoutEffect(() => {
    const pending = pendingSelectionRestoreRef.current;
    if (!pending) return;
    if (!fileContent || fileContent.path !== pending.path) {
      pendingSelectionRestoreRef.current = null;
      return;
    }
    const container = codeContainerRef.current;
    if (!container) return;
    if (applySelectionRestore(container, pending.startLine, pending.endLine, pending.selectionText)) {
      pendingSelectionRestoreRef.current = null;
    }
  }, [applySelectionRestore, fileContent, virtualRange.startIndex, virtualRange.endIndex]);

  useEffect(() => {
    if (!rightTabId) return;
    return registerFileViewerSnapshot(rightTabId, () => {
      if (isTransitioningFile) return null;
      const path = fileContent?.path ?? selectedPath;
      if (!path) return null;
      const container = codeContainerRef.current;
      if (isEditable && editorSurfaceRef.current) {
        const range = editorSurfaceRef.current.getSelectionRange();
        const snap = computeEditorSelectionSnapshot(activeEditorText, range.start, range.end);
        return {
          path,
          ...(highlightLines ? { line: highlightLines.start, endLine: highlightLines.end } : {}),
          ...(container ? { scrollTop: container.scrollTop } : {}),
          ...(snap ?? {}),
        };
      }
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
  }, [activeEditorText, fileContent?.path, highlightLines, isEditable, isTransitioningFile, rightTabId, selectedPath]);

  const textPath = fileContent?.path ?? null;
  const language = fileContent ? resolveHighlightLanguage(fileContent.language, fileContent.path) : null;
  const canFind = Boolean(
    fileContent && fileContent.content !== null && !fileContent.isBinary && codeLines.length > 0,
  );
  const matches = useMemo(
    () =>
      findOpen && canFind
        ? findMatches(codeLines, deferredFindQuery, {
            caseSensitive: findCaseSensitive,
            wholeWord: findWholeWord,
          })
        : EMPTY_FIND_MATCHES,
    [canFind, codeLines, deferredFindQuery, findCaseSensitive, findOpen, findWholeWord],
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
    dependencySource: Boolean(originLabel || isExternal || isVirtualDep),
    active: active && !isTransitioningFile,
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
    setReplaceOpen(false);
    setGoToLineOpen(false);
    setFindIndex(0);
    setCursorStatus(null);
  }, [textPath]);

  const readSingleLineSelection = useCallback((): string => {
    if (isEditable && editorSurfaceRef.current) {
      const range = editorSurfaceRef.current.getSelectionRange();
      if (range.end > range.start && range.end - range.start <= 120) {
        const selected = activeEditorText.slice(range.start, range.end);
        if (selected && !selected.includes("\n")) return selected;
      }
    }
    const container = codeContainerRef.current;
    if (container && typeof window !== "undefined") {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.anchorNode && container.contains(sel.anchorNode)) {
        const selected = sel.toString();
        if (selected && selected.length <= 120 && !selected.includes("\n")) return selected;
      }
    }
    return "";
  }, [activeEditorText, isEditable]);

  const openGoToLine = useCallback(() => {
    if (!canFind) return;
    if (isTextPreviewActive) handleTogglePreview(false);
    setFindOpen(false);
    setGoToLineInput(cursorStatus ? String(cursorStatus.line) : "");
    setGoToLineOpen(true);
    requestAnimationFrame(() => {
      goToLineInputRef.current?.focus();
      goToLineInputRef.current?.select();
    });
  }, [canFind, cursorStatus, handleTogglePreview, isTextPreviewActive]);

  const closeGoToLine = useCallback((refocusEditor = true) => {
    setGoToLineOpen(false);
    if (refocusEditor) {
      requestAnimationFrame(() => editorSurfaceRef.current?.focus());
    }
  }, []);

  const submitGoToLine = useCallback(() => {
    const parsed = parseGoToLineInput(goToLineInput, codeLines.length);
    if (!parsed) return;
    setGoToLineOpen(false);
    if (tabId && textPath) {
      useApp.getState().recordFileNavJump(
        tabId,
        {
          rightTabId,
          path: textPath,
          ...(cursorStatus?.line ? { line: cursorStatus.line } : {}),
        },
        { rightTabId, path: textPath, line: parsed.line },
      );
    }
    (onJumpToLine ?? onSelectLine)?.(parsed.line);
    requestAnimationFrame(() => {
      editorSurfaceRef.current?.setCaretLineCol(parsed.line, parsed.col);
    });
  }, [codeLines.length, cursorStatus?.line, goToLineInput, onJumpToLine, onSelectLine, rightTabId, tabId, textPath]);

  useEffect(() => {
    if (!goToLineOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!goToLinePopoverRef.current?.contains(event.target as Node)) {
        setGoToLineOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [goToLineOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || !active) return;
      const state = useApp.getState();
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const lower = event.key.toLowerCase();
      const hasModal = Boolean(document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]'));
      if (hasModal || state.settingsOpen || state.tasksOpen) return;

      const root = viewerRef.current;
      if (!root || root.getClientRects().length === 0 || root.closest("[inert]")) return;

      const matchedGlobal = matchShortcut(event, IS_MAC, state.settings.shortcuts);
      const targetEl = event.target instanceof Element ? event.target : null;
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      const insideViewer = Boolean(
        (activeEl && root.contains(activeEl)) || (targetEl && root.contains(targetEl)),
      );
      const editableSelector = 'input, textarea, [contenteditable="true"], [contenteditable=""]';
      const outsideEditable = Boolean(
        !insideViewer && (activeEl?.closest(editableSelector) || targetEl?.closest(editableSelector)),
      );
      const inViewerInput = Boolean(
        insideViewer &&
          (activeEl?.closest('input, [contenteditable="true"], [contenteditable=""]') ||
            targetEl?.closest('input, [contenteditable="true"], [contenteditable=""]')),
      );
      const resolveScopeIsFiles = () => {
        const flags = activeRightPaneFlags(tabId ?? state.activeTabId ?? undefined);
        return (
          resolveFindTarget({
            activeElement: document.activeElement,
            selectionNode: typeof window !== "undefined" ? window.getSelection()?.anchorNode : null,
            lastPointerScope: getLastPointerFindScope(),
            settingsOpen: state.settingsOpen,
            tasksOpen: state.tasksOpen,
            hasModal,
            hasActiveTab: Boolean(state.activeTabId),
            ...flags,
          }) === "files"
        );
      };

      // IDE Back / Forward navigation shortcuts inside the active File Viewer:
      // macOS IDEA: Cmd+Option+Left / Cmd+Option+Right; macOS VS Code: Ctrl+- / Ctrl+Shift+-; non-Mac: Alt+Left / Alt+Right
      const isBackNav =
        (IS_MAC && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft") ||
        (IS_MAC && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === "-" || event.code === "Minus")) ||
        (!IS_MAC && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowLeft");
      const isForwardNav =
        (IS_MAC && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowRight") ||
        (IS_MAC && event.ctrlKey && !event.metaKey && !event.altKey && event.shiftKey && (event.key === "_" || event.key === "-" || event.code === "Minus")) ||
        (!IS_MAC && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowRight");

      if (isBackNav || isForwardNav) {
        if (
          tabId &&
          shouldHandleFileViewerShortcut({
            kind: "nav-history",
            insideViewer,
            inViewerInput,
            outsideEditable,
            findScopeIsFiles: insideViewer ? true : resolveScopeIsFiles(),
            matchesGlobalShortcut: Boolean(matchedGlobal),
          })
        ) {
          if (state.navigateFileHistory(isBackNav ? -1 : 1, tabId)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }
        return;
      }

      if (!canFind) return;

      // Find Next / Find Previous while Find is open: Cmd+G / Cmd+Shift+G (macOS) or F3 / Shift+F3
      if (findOpen && matches.count > 0) {
        const isStepFind =
          (IS_MAC && mod && !event.altKey && lower === "g") ||
          (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "F3");
        if (isStepFind) {
          if (
            shouldHandleFileViewerShortcut({
              kind: "find-step",
              insideViewer,
              inViewerInput,
              outsideEditable,
              findScopeIsFiles: insideViewer ? true : resolveScopeIsFiles(),
              matchesGlobalShortcut: Boolean(matchedGlobal),
            })
          ) {
            event.preventDefault();
            event.stopPropagation();
            setFindIndex((prev) => {
              const clamped = Math.min(prev, matches.count - 1);
              return (clamped + (event.shiftKey ? -1 : 1) + matches.count) % matches.count;
            });
          }
          return;
        }
      }

      // Go to Line: Ctrl+G (VS Code on all platforms) or Cmd+L (IntelliJ IDEA on macOS when focus is in files)
      const isGoToLine =
        (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === "g") ||
        (IS_MAC && mod && !event.altKey && !event.shiftKey && lower === "l");
      if (isGoToLine) {
        if (
          shouldHandleFileViewerShortcut({
            kind: "go-to-line",
            insideViewer,
            inViewerInput,
            outsideEditable,
            findScopeIsFiles: resolveScopeIsFiles(),
            matchesGlobalShortcut: Boolean(matchedGlobal),
          })
        ) {
          event.preventDefault();
          event.stopPropagation();
          openGoToLine();
        }
        return;
      }

      const isFind = matchedGlobal?.id === "file-find";
      const isReplace =
        isEditable &&
        ((IS_MAC && mod && event.altKey && !event.shiftKey && lower === "f") ||
          (!IS_MAC && mod && !event.altKey && !event.shiftKey && lower === "h"));
      if (!isFind && !isReplace) return;
      if (!resolveScopeIsFiles()) return;
      event.preventDefault();
      if (isTextPreviewActive) handleTogglePreview(false);
      const selectedSeed = readSingleLineSelection();
      if (selectedSeed) {
        setFindQuery(selectedSeed);
        setFindIndex(0);
      }
      setGoToLineOpen(false);
      setFindOpen(true);
      if (isReplace) setReplaceOpen(true);
      requestAnimationFrame(() => {
        if (isReplace && (selectedSeed || findQuery)) {
          replaceInputRef.current?.focus();
          replaceInputRef.current?.select();
        } else {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        }
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    canFind,
    findOpen,
    findQuery,
    handleTogglePreview,
    isEditable,
    isTextPreviewActive,
    matches.count,
    openGoToLine,
    readSingleLineSelection,
    tabId,
  ]);

  useEffect(() => {
    if (!active || !isEditable || !onSave) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      const root = viewerRef.current;
      if (!root || root.getClientRects().length === 0 || root.closest("[inert]")) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      const target = event.target as Node | null;
      const insideViewer =
        root.contains(document.activeElement) || (target ? root.contains(target) : false);
      if (!insideViewer) return;
      event.preventDefault();
      event.stopPropagation();
      onSave(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, isEditable, onSave]);

  const handleReplaceCurrent = useCallback(() => {
    if (!isEditable || !findQuery || matches.count === 0) return;
    const idx = activeFindIndex;
    const lineNum = matches.lines[idx] + 1;
    const col = matches.columns[idx];
    const starts = buildLineStarts(activeEditorText);
    const startOff = lineColToOffset(starts, activeEditorText.length, lineNum, col);
    const endOff = startOff + matches.length;
    const res = applyReplaceMatch(activeEditorText, startOff, endOff, replaceQuery);
    if (editorSurfaceRef.current) {
      editorSurfaceRef.current.applyExternalEdit(res.text, res.selectionStart, res.selectionEnd, true);
    } else {
      handleEditorTextChange(res.text);
    }
  }, [activeEditorText, activeFindIndex, findQuery, handleEditorTextChange, isEditable, matches, replaceQuery]);

  const handleReplaceAll = useCallback(() => {
    if (!isEditable || !findQuery || matches.count === 0) return;
    const { text: nextText, count } = applyReplaceAll(
      activeEditorText,
      findQuery,
      replaceQuery,
      findCaseSensitive,
      findWholeWord,
    );
    if (count === 0) return;
    if (editorSurfaceRef.current) {
      editorSurfaceRef.current.applyExternalEdit(nextText, 0, 0, true);
    } else {
      handleEditorTextChange(nextText);
    }
    useApp.getState().showToast(msg("已替换 {count} 处", { count }), "info");
  }, [
    activeEditorText,
    findCaseSensitive,
    findQuery,
    findWholeWord,
    handleEditorTextChange,
    isEditable,
    matches.count,
    replaceQuery,
  ]);

  useEffect(() => {
    const onSelectionChange = () => {
      if (suppressSelectionClearRef.current) {
        suppressSelectionClearRef.current = false;
        return;
      }
      virtualSelectAllRef.current = false;
    };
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
        if (!wrapLinesRef.current && virtualRangeRef.current.virtualized) {
          suppressSelectionClearRef.current = true;
          virtualSelectAllRef.current = true;
          setTimeout(() => {
            suppressSelectionClearRef.current = false;
          }, 0);
        }
        selection.removeAllRanges();
        selection.addRange(range);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, canFind, isTextPreviewActive]);

  const findHighlights = useMemo<CodeFindHighlights | null>(() => {
    if (!active || !findOpen || matches.count === 0 || isTextPreviewActive) return null;
    return {
      lines: matches.lines,
      columns: matches.columns,
      length: matches.length,
      activeIndex: activeFindIndex,
    };
  }, [active, activeFindIndex, findOpen, isTextPreviewActive, matches]);

  // Keep the original Git side stable while edits shift the displayed lines.
  const draftBase = useMemo(
    () => isUsingDraft && preparedBase ? gutterBaseLines(preparedBase.normalizedText, gutterDiffModel) : null,
    [gutterDiffModel, isUsingDraft, preparedBase],
  );
  const draftInput = useMemo(() => draftBase && { base: draftBase, text: activeEditorText }, [draftBase, activeEditorText]);
  const deferredDraft = useDeferredValue(draftInput);
  const displayedGutter = useMemo(() => {
    if (!isUsingDraft) return gutterDiffModel;
    if (!deferredDraft || deferredDraft.base !== draftBase) return null;
    return draftGutterMarkers(deferredDraft.base, deferredDraft.text);
  }, [deferredDraft, draftBase, gutterDiffModel, isUsingDraft]);

  const handleRevertGutterHunk = useCallback(
    (marker: FileGutterMarker) => {
      if (!isEditable || !displayedGutter || (isUsingDraft && deferredDraft?.text !== activeEditorText)) return;
      const hunk = displayedGutter.hunks[marker.hunkIndex];
      if (!hunk || !displayedGutter.markers.includes(marker)) return;
      const res = applyRevertHunk(activeEditorText, hunk, marker);
      if (!res.ok) {
        useApp.getState().showToast(res.reason, "warn");
        return;
      }
      if (editorSurfaceRef.current) {
        const startOffset = lineColToOffset(
          buildLineStarts(res.text),
          res.text.length,
          marker.newStartIndex + 1,
          0,
        );
        editorSurfaceRef.current.focus();
        editorSurfaceRef.current.applyExternalEdit(res.text, startOffset, startOffset, true);
      } else {
        handleEditorTextChange(res.text);
      }
      useApp.getState().showToast(msg("已还原此改动块（按 ⌘S 保存）"), "info");
    },
    [activeEditorText, deferredDraft, displayedGutter, handleEditorTextChange, isEditable, isUsingDraft],
  );

  const lastFind = useRef<{ query: string; index: number; scrolledHorizontally: boolean } | null>(null);
  useEffect(() => {
    if (!active || !findOpen || matches.count === 0 || isTextPreviewActive) {
      if (!findOpen || !matches.count) lastFind.current = null;
      return;
    }
    const container = codeContainerRef.current;
    if (!container) return;

    const isNewTarget =
      lastFind.current?.query !== deferredFindQuery ||
      lastFind.current?.index !== activeFindIndex;
    if (isNewTarget) {
      lastFind.current = {
        query: deferredFindQuery,
        index: activeFindIndex,
        scrolledHorizontally: false,
      };
      const targetLineIdx = matches.lines[activeFindIndex];
      if (!wrapLines && virtualRange.virtualized) {
        const targetScrollTop = computeScrollTopForIndex({
          index: targetLineIdx,
          itemHeight: rowHeightRef.current,
          viewportHeight: container.clientHeight || codeViewportHeightRef.current,
          totalCount: codeLines.length,
          align: "nearest",
          currentScrollTop: container.scrollTop,
          paddingTop: CODE_PADDING_TOP,
        });
        if (
          Math.abs(targetScrollTop - container.scrollTop) > 0.5 ||
          targetLineIdx < virtualRange.startIndex ||
          targetLineIdx >= virtualRange.endIndex
        ) {
          container.scrollTop = targetScrollTop;
          setCodeScrollTop(targetScrollTop);
        }
      } else {
        const lineEl = container.querySelector<HTMLElement>(`[data-code-line="${targetLineIdx + 1}"]`);
        lineEl?.scrollIntoView({ block: "nearest" });
      }
    }

    if (lastFind.current && !lastFind.current.scrolledHorizontally) {
      const targetLineIdx = matches.lines[activeFindIndex];
      const lineEl = container.querySelector<HTMLElement>(`[data-code-line="${targetLineIdx + 1}"]`);
      const activeRange = lineEl
        ? textRangeInElement(lineEl, matches.columns[activeFindIndex], matches.columns[activeFindIndex] + matches.length)
        : null;
      if (activeRange) {
        lastFind.current.scrolledHorizontally = true;
        const rect = activeRange.getBoundingClientRect();
        const box = container.getBoundingClientRect();
        const gutter = container.querySelector<HTMLElement>(".code-viewer-sticky-gutter");
        const left = gutter?.getBoundingClientRect().right ?? box.left;
        if (!wrapLines && rect.right > box.right - 8) container.scrollLeft += rect.right - box.right + 48;
        else if (!wrapLines && rect.left < left + 8) container.scrollLeft -= left - rect.left + 48;
        if (wrapLines && (rect.top < box.top || rect.bottom > box.bottom)) {
          container.scrollTop += rect.top - box.top - container.clientHeight / 3;
        }
      }
    }
  }, [
    active,
    activeFindIndex,
    codeLines.length,
    deferredFindQuery,
    findOpen,
    isTextPreviewActive,
    matches,
    virtualRange.endIndex,
    virtualRange.startIndex,
    virtualRange.virtualized,
    wrapLines,
  ]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    requestAnimationFrame(() => editorSurfaceRef.current?.focus());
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
    gutterDigits >= 5 ? "w-16" : gutterDigits === 4 ? "w-14" : "w-12";

  const showBlameColumn = Boolean(
    blameOpen && !isTextPreviewActive && codeLines.length > 0,
  );
  const blameBaseMap = useMemo(
    () => (showBlameColumn && blameRanges ? buildBlameLineMap(blameRanges, baseEditorLines.length) : null),
    [baseEditorLines.length, blameRanges, showBlameColumn],
  );
  const blameEntries = useMemo(
    () => (blameBaseMap ? alignBlameLineMap(baseEditorLines, codeLines, blameBaseMap) : null),
    [baseEditorLines, blameBaseMap, codeLines],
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

      const fullPath = isExternal || isVirtualDep ? displayPath : joinAbsoluteFilePath(cwd, rawDisplayPath);
      const resolved = resolveFileCodeRefContext({
        fullPath,
        rawText: activeEditorText,
        codeLines,
        editable: isEditable,
        editableSelection: editorSurfaceRef.current?.getSelectionRange() ?? null,
        virtualSelectAll:
          virtualSelectAllRef.current && !wrapLinesRef.current && virtualRangeRef.current.virtualized,
        container: codeContainerRef.current,
        domSelection: typeof window !== "undefined" ? window.getSelection() : null,
        eventTarget: target,
        fallbackLine: cursorStatus?.line ?? null,
      });

      const itemCount =
        (canBlame && onToggleBlame ? 1 : 0) +
        (blameOpen && onRefreshBlame ? 1 : 0) +
        (blameEntry?.committed ? 2 : 0) +
        (resolved.codeRef ? 2 : 0) +
        3;
      if (itemCount === 0) return;

      event.preventDefault();
      event.stopPropagation();
      clearReferenceHover();
      setBlamePopover(null);
      const menuHeight = itemCount * CONTEXT_MENU_ITEM_HEIGHT + 16;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      const pos = clampContextMenuPosition(
        event.clientX,
        event.clientY,
        204,
        menuHeight,
        vw,
        vh,
      );
      setCodeContextMenu({
        ...pos,
        blameEntry,
        selection: resolved.selectedText,
        codeRef: resolved.codeRef,
      });
    },
    [
      activeEditorText,
      blameEntries,
      blameOpen,
      canBlame,
      clearReferenceHover,
      codeLines,
      cursorStatus?.line,
      cwd,
      displayPath,
      isEditable,
      isExternal,
      isVirtualDep,
      onRefreshBlame,
      onToggleBlame,
      rawDisplayPath,
    ],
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

  const handleCodeScroll = useCallback(() => {
    clearReferenceHover();
    if (tabId) {
      if (scrollNotifyTimerRef.current !== null) {
        clearTimeout(scrollNotifyTimerRef.current);
      }
      scrollNotifyTimerRef.current = setTimeout(() => {
        scrollNotifyTimerRef.current = null;
        notifyWorkspaceFileScrollChanged(tabId);
      }, SCROLL_NOTIFY_IDLE_MS);
    }
    if (wrapLinesRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = codeContainerRef.current;
      if (!el) return;
      const nextScrollTop = el.scrollTop;
      const nextRange = computeVirtualRange({
        scrollTop: nextScrollTop,
        viewportHeight: codeViewportHeightRef.current || el.clientHeight,
        totalCount: codeLinesLenRef.current,
        itemHeight: rowHeightRef.current,
        threshold: CODE_VIRTUAL_THRESHOLD,
        overscan: CODE_VIRTUAL_OVERSCAN,
        step: CODE_VIRTUAL_STEP,
        ssrCount: CODE_VIRTUAL_SSR_COUNT,
      });
      const prevRange = virtualRangeRef.current;
      if (
        prevRange.virtualized !== nextRange.virtualized ||
        prevRange.startIndex !== nextRange.startIndex ||
        prevRange.endIndex !== nextRange.endIndex
      ) {
        setCodeScrollTop(nextScrollTop);
      }
    });
  }, [clearReferenceHover, tabId]);

  const handleCodeCopy = useCallback(
    (event: React.ClipboardEvent) => {
      if (virtualSelectAllRef.current && !wrapLines && virtualRange.virtualized) {
        event.preventDefault();
        event.clipboardData?.setData("text/plain", codeLines.join("\n"));
      }
    },
    [codeLines, virtualRange.virtualized, wrapLines],
  );

  const handleClearSelectAll = useCallback(() => {
    virtualSelectAllRef.current = false;
  }, []);

  const handleEditableSave = useCallback(() => {
    onSave?.(false);
  }, [onSave]);

  const handleViewerMouseNav = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!active || !tabId) return;
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        event.stopPropagation();
        useApp.getState().navigateFileHistory(event.button === 3 ? -1 : 1, tabId);
      }
    },
    [active, tabId],
  );

  const fallbackIndent = useMemo(
    () => (hasCodeSurface ? detectIndentStyle(activeEditorText, language) : null),
    [activeEditorText, hasCodeSurface, language],
  );

  if (!selectedPath) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
        {onToggleTree && treeVisible === false && (
          <div className="flex shrink-0 items-center border-b border-line bg-canvas px-3 py-2">
            <button
              ref={restoreTreeButtonRef}
              type="button"
              onClick={onToggleTree}
              title={msg("展开左侧文件树")}
              aria-label={msg("展开文件树")}
              aria-expanded={false}
              aria-controls={treeControlsId}
              className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderTree size={14} />
              <span>{msg("展开左侧文件树")}</span>
            </button>
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <IconFile size={24} className="text-subtle" />
          <p className="text-[12.5px] text-muted">{msg("双击左侧文件打开标签页")}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={viewerRef}
      data-find-scope="files"
      onMouseDown={handleViewerMouseNav}
      onAuxClick={(event) => {
        if (event.button === 3 || event.button === 4) event.preventDefault();
      }}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
    >
      {/* Sticky File Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-canvas px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {onToggleTree && treeVisible === false && (
            <button
              ref={restoreTreeButtonRef}
              type="button"
              onClick={onToggleTree}
              title={msg("展开左侧文件树")}
              aria-label={msg("展开文件树")}
              aria-expanded={false}
              aria-controls={treeControlsId}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderTree size={14} />
            </button>
          )}

          {showDependencyBadge ? (
            <span
              title={
                originLabel
                  ? msg("外部依赖只读源码（{origin}）", { origin: originLabel })
                  : msg("外部依赖只读源码")
              }
              className="shrink-0 rounded-[5px] bg-blue-soft/70 px-1.5 py-px text-[10.5px] font-medium text-blue"
            >
              {msg("依赖")}
            </span>
          ) : isExternal ? (
            <span
              title={msg("工作区外文件（只读预览）")}
              className="shrink-0 rounded-[5px] bg-hover px-1.5 py-px text-[10.5px] font-medium text-muted"
            >
              {msg("外部")}
            </span>
          ) : null}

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
              className={`min-w-0 truncate font-medium ${
                fileGitStatus ? gitStatusFileNameClass(fileGitStatus) : "text-ink"
              } ${
                breadcrumbs.dirs.length > 0 ? "max-w-[70%] shrink-0" : "flex-1"
              }`}
            >
              {breadcrumbs.dirs.length === 0 && displayPath.startsWith("/") ? "/" : ""}
              {breadcrumbs.fileName || displayPath}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {dirty && isEditable && (
            <div className="flex items-center gap-1">
              {onDiscardDraft && (
                <button
                  type="button"
                  disabled={saving || resolvingConflict}
                  onClick={onDiscardDraft}
                  title={msg("放弃修改")}
                  aria-label={msg("放弃修改")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconUndo size={13} />
                </button>
              )}
              {onSave && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onSave(false)}
                  title={IS_MAC ? msg("保存 (⌘S)") : msg("保存 (Ctrl+S)")}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? msg("保存中…") : msg("保存")}
                </button>
              )}
            </div>
          )}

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
              <SelectionThumb value={String(effectivePreviewMode)} />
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
          className="popover-panel mx-3 my-1.5 flex max-w-[calc(100%-1.5rem)] shrink-0 flex-col gap-1 self-end px-2 py-1.5"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !findImeGuard.isImeEvent(event)) {
              event.preventDefault();
              event.stopPropagation();
              closeFind();
            }
          }}
        >
          <div className="flex items-center gap-1">
            {isEditable && (
              <button
                type="button"
                onClick={() => setReplaceOpen((v) => !v)}
                aria-expanded={replaceOpen}
                title={msg("切换替换")}
                aria-label={msg("切换替换")}
                className="flex h-6 w-5 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {replaceOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
              </button>
            )}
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
            <button
              type="button"
              onClick={() => {
                setFindCaseSensitive((v) => !v);
                setFindIndex(0);
              }}
              aria-pressed={findCaseSensitive}
              title={msg("区分大小写")}
              aria-label={msg("区分大小写")}
              className={`flex h-6 w-6 items-center justify-center rounded-md font-mono text-[11px] font-medium transition-colors hover:bg-hover hover:text-ink ${
                findCaseSensitive ? "bg-active text-ink" : "text-muted"
              }`}
            >
              Aa
            </button>
            <button
              type="button"
              onClick={() => {
                setFindWholeWord((v) => !v);
                setFindIndex(0);
              }}
              aria-pressed={findWholeWord}
              title={msg("全词匹配")}
              aria-label={msg("全词匹配")}
              className={`flex h-6 w-6 items-center justify-center rounded-md font-mono text-[11px] font-medium transition-colors hover:bg-hover hover:text-ink ${
                findWholeWord ? "bg-active text-ink" : "text-muted"
              }`}
            >
              W
            </button>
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
          {replaceOpen && isEditable && (
            <div className="flex items-center gap-1 pl-6">
              <input
                ref={replaceInputRef}
                autoCorrect="off"
                autoCapitalize="off"
                value={replaceQuery}
                onChange={(event) => setReplaceQuery(event.target.value)}
                onCompositionStart={findImeGuard.onCompositionStart}
                onCompositionEnd={findImeGuard.onCompositionEnd}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || findImeGuard.isImeEvent(event)) return;
                  event.preventDefault();
                  if (event.metaKey || event.ctrlKey) handleReplaceAll();
                  else handleReplaceCurrent();
                }}
                placeholder={msg("替换为")}
                aria-label={msg("替换为")}
                spellCheck={false}
                autoComplete="off"
                className="h-6 w-44 min-w-0 rounded border border-line bg-surface-2 px-1.5 text-ui-sm text-ink outline-none placeholder:text-muted focus:border-line-strong"
              />
              <button
                type="button"
                disabled={!findQuery || matches.count === 0}
                onClick={handleReplaceCurrent}
                className="h-6 rounded-md px-2 text-ui-xs text-ink transition-colors hover:bg-hover disabled:opacity-40"
              >
                {msg("替换")}
              </button>
              <button
                type="button"
                disabled={!findQuery || matches.count === 0}
                onClick={handleReplaceAll}
                className="h-6 rounded-md px-2 text-ui-xs text-ink transition-colors hover:bg-hover disabled:opacity-40"
              >
                {msg("全部替换")}
              </button>
            </div>
          )}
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
          constant={symbolPicker.constant}
          symbol={symbolPicker.symbol}
          ownerType={symbolPicker.ownerType}
          mode={symbolPicker.mode}
          matches={symbolPicker.matches}
          onClose={() => setSymbolPicker(null)}
          onChoose={openSymbolMatch}
        />
      )}

      {goToLineOpen && canFind && (
        <div
          ref={goToLinePopoverRef}
          role="dialog"
          aria-label={msg("跳转到行")}
          className="popover-panel mx-3 my-1.5 flex max-w-[calc(100%-1.5rem)] shrink-0 items-center gap-1.5 self-end px-2.5 py-1.5"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !goToLineImeGuard.isImeEvent(event)) {
              event.preventDefault();
              event.stopPropagation();
              closeGoToLine(true);
            }
          }}
        >
          <input
            ref={goToLineInputRef}
            type="text"
            inputMode="numeric"
            value={goToLineInput}
            onChange={(event) => setGoToLineInput(event.target.value)}
            onCompositionStart={goToLineImeGuard.onCompositionStart}
            onCompositionEnd={goToLineImeGuard.onCompositionEnd}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || goToLineImeGuard.isImeEvent(event)) return;
              event.preventDefault();
              submitGoToLine();
            }}
            placeholder={msg("行号或 行:列 (1–{total})", { total: codeLines.length })}
            aria-label={msg("跳转到行")}
            spellCheck={false}
            autoComplete="off"
            className="h-6 w-48 min-w-0 bg-transparent px-1 font-mono text-ui-sm text-ink outline-none placeholder:text-subtle"
          />
          <button
            type="button"
            disabled={!parseGoToLineInput(goToLineInput, codeLines.length)}
            onClick={submitGoToLine}
            className="h-6 shrink-0 rounded-md px-2 text-ui-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-40"
          >
            {msg("跳转")}
          </button>
          <button
            type="button"
            onClick={() => closeGoToLine(true)}
            title={msg("关闭 (Esc)")}
            aria-label={msg("关闭")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={12} />
          </button>
        </div>
      )}

      {/* Viewer Body */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {isTransitioningFile && (
          <div aria-hidden="true" className="file-viewer-loading-bar" />
        )}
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

            {externalConflict && isEditable && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-[11.5px] text-warn">
                <span>{msg("文件已在外部修改")}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {onReloadFromDisk && (
                    <button
                      type="button"
                      disabled={saving || resolvingConflict}
                      onClick={onReloadFromDisk}
                      className="rounded-md px-2 py-0.5 font-medium text-warn transition-colors hover:bg-warn/15"
                    >
                      {msg("重新加载")}
                    </button>
                  )}
                  {onSave && (
                    <button
                      type="button"
                      disabled={saving || resolvingConflict}
                      onClick={() => onSave(true)}
                      className="rounded-md bg-warn px-2 py-0.5 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      {msg("覆盖保存")}
                    </button>
                  )}
                </div>
              </div>
            )}

            {(isDecompiled || originLabel) && !isTextPreviewActive && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface/65 px-3 py-1 text-[11.5px] text-muted">
                <span className="min-w-0 truncate">
                  {isDecompiled
                    ? originLabel
                      ? msg("反编译 .class 文件 · {origin}", { origin: originLabel })
                      : msg("反编译 .class 文件")
                    : msg("外部依赖只读源码 · {origin}", { origin: originLabel! })}
                </span>
              </div>
            )}

            {previewKind === "markdown" && isTextPreviewActive ? (
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                {activePreviewText.length === 0 ? (
                  <p className="text-[12.5px] italic text-subtle">{msg("（空文件）")}</p>
                ) : (
                  <Markdown text={activePreviewText} />
                )}
              </div>
            ) : previewKind === "html" && isTextPreviewActive ? (
              effectiveDraftText === undefined && stampedPreviewUrl ? (
                <iframe
                  key={stampedPreviewUrl}
                  src={stampedPreviewUrl}
                  title={fileContent.name}
                  sandbox="allow-scripts allow-forms allow-popups"
                  className="min-h-0 w-full flex-1 border-0 bg-white"
                />
              ) : activePreviewText.length === 0 ? (
                <div className="flex flex-1 items-center justify-center text-[12.5px] italic text-subtle">
                  {msg("（空文件）")}
                </div>
              ) : (
                <iframe
                  key={`${fileContent.path}:${fileContent.stamp ?? fileContent.size}`}
                  srcDoc={activePreviewText}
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
                    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface/70 px-3 py-1.5 text-[11.5px] text-muted">
                      <span>
                        {parsedCsv.columnsTruncated
                          ? msg("仅展示部分表格（{shown}/{total} 行，{cols}/{totalCols} 列），完整内容请查看源码", {
                              shown: parsedCsv.rows.length,
                              total: parsedCsv.totalRows,
                              cols: parsedCsv.columnCount,
                              totalCols: parsedCsv.totalColumns,
                            })
                          : msg("仅展示前 {shown} 行（共 {total} 行）", {
                              shown: parsedCsv.rows.length,
                              total: parsedCsv.totalRows,
                            })}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleTogglePreview(false)}
                        className="shrink-0 text-muted transition-colors hover:text-ink"
                      >
                        {msg("查看源码")}
                      </button>
                    </div>
                  )}
                  <div className="min-h-0 flex-1 overflow-auto">
                    <table className="w-full border-collapse text-left text-[12px] text-ink">
                      <thead className="helm-sticky-bar sticky top-0 z-10 bg-surface">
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
            ) : codeLines.length === 0 && !isEditable ? (
              <div className="flex flex-1 items-center justify-center text-[12.5px] italic text-subtle">
                {msg("（空文件）")}
              </div>
            ) : (
              <>
                <CodeEditorSurface
                  ref={editorSurfaceRef}
                  fileKey={editorFileKey!}
                  rawText={activeEditorText}
                  codeLines={codeLines}
                  fullHighlightedLines={fullHighlightedLines}
                  viewportHighlightSlice={viewportHighlightSlice}
                  language={language}
                  highlightContainerClassName={highlightContainerClass({ language })}
                  editable={isEditable}
                  active={active}
                  wrapLines={wrapLines}
                  maxLineChars={maxLineChars}
                  rowHeight={rowHeight}
                  gutterWidthClass={gutterWidthClass}
                  highlightLines={isTransitioningFile ? null : highlightLines}
                  virtualRange={virtualRange}
                  showBlameColumn={showBlameColumn}
                  blameEntries={blameEntries}
                  renderBlameCell={renderBlameCell}
                  codeContainerRef={codeContainerRef}
                  codeSelectionRef={codeSelectionRef}
                  findHighlights={findHighlights}
                  gutterDiffModel={displayedGutter}
                  onRevertGutterHunk={isEditable && displayedGutter ? handleRevertGutterHunk : undefined}
                  onOpenFileDiff={onOpenFileDiff}
                  onSelectLine={onSelectLine}
                  onDismissJumpHighlight={onDismissJumpHighlight}
                  onTextChange={isEditable ? handleEditorTextChange : undefined}
                  onSave={isEditable && onSave ? handleEditableSave : undefined}
                  onCursorStatusChange={setCursorStatus}
                  onCodeMouseMove={handleCodeMouseMove}
                  onCodeMouseDown={handleCodeMouseDown}
                  onCodeClick={handleCodeClick}
                  onCodeCopy={handleCodeCopy}
                  onCodeContextMenu={handleCodeContextMenu}
                  onCodeMouseLeave={clearReferenceHover}
                  onCodeScroll={handleCodeScroll}
                  onSelectAllClear={handleClearSelectAll}
                />
                {hasCodeSurface && (
                  <div className="flex h-[22px] shrink-0 select-none items-center justify-between gap-3 border-t border-line bg-canvas px-3 font-mono text-[11px] tabular-nums text-subtle">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <button
                        type="button"
                        onClick={openGoToLine}
                        title={IS_MAC ? msg("跳转到行 (⌃G / ⌘L)") : msg("跳转到行 (Ctrl+G)")}
                        aria-label={msg("跳转到行")}
                        className="code-status-action cursor-pointer text-left text-subtle"
                      >
                        {cursorStatus ? (
                          <span>
                            {msg("行 {line}, 列 {col}", { line: cursorStatus.line, col: cursorStatus.col })}
                            {cursorStatus.selectionChars > 0
                              ? ` · ${msg("{count} 选中", { count: cursorStatus.selectionChars })}`
                              : ""}
                          </span>
                        ) : (
                          <span>{msg("第 {line} 行", { line: codeLines.length })}</span>
                        )}
                      </button>
                      {dirty && <span className="text-blue">{msg("未保存")}</span>}
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      {(cursorStatus?.indentStyle ?? fallbackIndent) && (
                        <span>
                          {(cursorStatus?.indentStyle ?? fallbackIndent)!.useTabs
                            ? msg("Tab 缩进")
                            : msg("{size} 空格", {
                                size: (cursorStatus?.indentStyle ?? fallbackIndent)!.size,
                              })}
                        </span>
                      )}
                      <span>{activeEol === "\r\n" ? "CRLF" : "LF"}</span>
                      {!isEditable && <span>{msg("只读")}</span>}
                    </div>
                  </div>
                )}
              </>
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
            className="popover-panel fixed z-50 flex w-[204px] flex-col gap-0.5 p-1"
            onContextMenu={(event) => event.preventDefault()}
          >
            <button type="button" role="menuitem" disabled={!codeContextMenu.selection}
              onClick={() => { void writeClipboardText(codeContextMenu.selection); setCodeContextMenu(null); }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover disabled:opacity-40">
              <IconCopy size={13.5} className="text-muted" />
              <span>{msg("复制")}</span>
            </button>
            {codeContextMenu.codeRef && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const ref = codeContextMenu.codeRef;
                    setCodeContextMenu(null);
                    if (!ref) return;
                    useApp.getState().insertCodeRefIntoDraft(ref, tabId);
                  }}
                  className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                >
                  <IconPlus size={13.5} className="text-muted" />
                  <span>{msg("添加到对话")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const ref = codeContextMenu.codeRef;
                    setCodeContextMenu(null);
                    if (!ref) return;
                    const formatted = formatCodeRefText(ref.path, ref.startLine, ref.endLine);
                    void writeClipboardText(formatted).then((ok) => {
                      if (ok) useApp.getState().showToast(msg("已复制代码位置"), "info");
                    });
                  }}
                  className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                >
                  <CodeRefChipIcon size={13.5} className="text-muted" />
                  <span>{msg("复制代码位置")}</span>
                </button>
              </>
            )}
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
});

function countTurnEnds(items: readonly { kind: string }[]): number {
  let count = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].kind === "turn_end") count += 1;
  }
  return count;
}

export const FilesPane = memo(
  function FilesPane({
    tab,
    workbenchTabId,
    fileTabs,
    fileRevealRequest,
    active,
    fullscreen,
    onRequestFullscreen,
  }: FilesPaneProps) {
  const { showToast } = useApp.getState();
  const {
    fileStatuses: gitFileStatuses,
    dirStatuses: gitDirStatuses,
    repoRelPaths: gitRepoRelPaths,
    refresh: refreshGitStatuses,
  } = useWorkspaceGitFileStatuses(tab.cwd, { active });

  const rootRef = useRef<HTMLDivElement>(null);
  const treeContainerId = useId();
  const collapseTreeBtnRef = useRef<HTMLButtonElement>(null);
  const restoreTreeBtnRef = useRef<HTMLButtonElement>(null);
  const pendingTreeFocusRef = useRef<"collapse" | "expand" | null>(null);
  const layout = useWorkbenchLayout(rootRef);
  const isWide = layout === "wide";
  const [storedTreeWidth, setStoredTreeWidth] = useState(DEFAULT_TREE_WIDTH);
  const [dragTreeWidth, setDragTreeWidth] = useState<number | null>(null);
  const treeWidth = dragTreeWidth ?? storedTreeWidth;

  const [sortOrder, setSortOrder] = useState<FileSortOrder>("asc");
  const [showHidden, setShowHidden] = useState(false);

  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;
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
  const [treeHidden, setTreeHidden] = useState(false);
  const [draftsByPath, setDraftsByPath] = useState<Record<string, FileDraft>>({});
  const draftsRef = useRef<Record<string, FileDraft>>({});
  draftsRef.current = draftsByPath;
  const pendingSaves = useRef(new Map<string, FileDraft>());
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const resolvingConflictRef = useRef(false);
  const resolvingSeqRef = useRef(0);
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
    selectionStartOffset?: number;
    selectionEndOffset?: number;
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
  const blamePathSeqRef = useRef<Map<string, number>>(new Map());
  const blameInFlightRef = useRef<Map<string, { versionKey: string; token: symbol; promise: Promise<void> }>>(new Map());

  useLayoutEffect(() => {
    const dirtyPaths = Object.entries(draftsByPath)
      .filter(([, draft]) => draft.dirty)
      .map(([path]) => path);
    syncDirtyPathsForRightTab(workbenchTabId, dirtyPaths);
  }, [draftsByPath, workbenchTabId]);

  useLayoutEffect(() => {
    return registerFileDraftGuard(workbenchTabId, {
      getDirtyPaths: () =>
        Object.entries(draftsRef.current)
          .filter(([, draft]) => draft.dirty)
          .map(([path]) => path),
      discardDrafts: (paths) => {
        const removeSet = new Set(paths);
        setDraftsByPath((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const path of removeSet) {
            if (path in next) {
              delete next[path];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
    });
  }, [workbenchTabId]);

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

  const loadDirectory = useCallback(
    async (relDir: string, gen: number, targetCwd: string, hidden: boolean) => {
      if (activeCwdRef.current !== targetCwd) return null;
      const token = beginDirLoad(dirLoadTrackerRef.current, relDir, gen);
      if (token === null) return null;
      setLoadingDirs((prev) => (prev[relDir] ? prev : { ...prev, [relDir]: true }));
      try {
        const entries = await bridge.listWorkspaceDir(targetCwd, relDir, hidden);
        if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return null;
        setDirEntries((prev) =>
          updateDirEntriesBounded(prev, relDir, entries, expandedDirsRef.current),
        );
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

  const rememberPreviewMode = useCallback((path: string, mode: boolean) => {
    const map = previewModeByPathRef.current;
    if (map.has(path)) map.delete(path);
    map.set(path, mode);
    while (map.size > MAX_PREVIEW_MODE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }, []);

  const handleTogglePreviewMode = useCallback(
    (next: boolean) => {
      setPreviewMode(next);
      if (next) {
        setHighlightLines(null);
      }
      const contentPath = fileContentRef.current?.path;
      const selPath = selectedPathRef.current;
      if (contentPath) {
        rememberPreviewMode(contentPath, next);
      }
      if (selPath && selPath !== contentPath) {
        rememberPreviewMode(selPath, next);
      }
    },
    [rememberPreviewMode],
  );

  const cacheLoadedFile = useCallback((targetCwd: string, data: WorkspaceFileContent) => {
    const stamp = data.stamp ?? null;
    const existing = fileViewerCache.get(targetCwd, data.path);
    if (existing && existing.stamp === stamp && isSameFileContent(existing.content, data)) {
      return;
    }
    const lines = data.content !== null ? splitCodeLines(data.content) : [];
    const maxLineChars = lines.length > 0 ? computeMaxLineChars(lines) : 0;
    fileViewerCache.set(targetCwd, data.path, {
      stamp,
      content: data,
      lines,
      maxLineChars,
      highlightedLines: null,
      highlightedComplete: false,
    });
  }, []);

  const loadFile = useCallback(
    async (
      relPath: string,
      opts?: { preserveExisting?: boolean; silent?: boolean; forceSource?: boolean; fromHistory?: boolean },
    ) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd) return;
      const seq = ++fileSeqRef.current;
      const cached = fileViewerCache.get(targetCwd, relPath);
      if (!opts?.preserveExisting && !opts?.silent && cached) {
        fileStampRef.current = { path: cached.content.path, stamp: cached.stamp };
        fileLoadingRef.current = false;
        setFileError(null);
        setFileLoading(false);
        setPreviewMode(resolveInitialPreviewMode(relPath, opts?.forceSource, opts?.fromHistory));
        setFileContent(cached.content);

        const isVirtualDep = isVirtualDependencyPath(relPath);
        if (!isVirtualDep && cached.stamp !== null && bridge.workspaceFileStamps) {
          void bridge
            .workspaceFileStamps(targetCwd, [relPath])
            .then((stamps) => {
              if (fileSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
              const liveStamp = stamps[0] ?? null;
              if (liveStamp !== cached.stamp) {
                void loadFile(relPath, { preserveExisting: true, silent: true });
              }
            })
            .catch(() => {
              // Ignore transient stat failures; polling will catch updates.
            });
        } else if (!isVirtualDep && cached.stamp === null) {
          void bridge
            .readWorkspaceFile(targetCwd, relPath)
            .then((data) => {
              if (fileSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
              cacheLoadedFile(targetCwd, data);
              fileStampRef.current = { path: data.path, stamp: data.stamp ?? null };
              if (isSameFileContent(fileContentRef.current, data) && fileErrorRef.current === null) {
                return;
              }
              clearJavaLookups();
              setFileContent(data);
              setFileError(null);
            })
            .catch(() => {
              // Keep cached content if background confirmation fails transiently.
            });
        }
        return;
      }

      fileLoadingRef.current = true;
      if (!opts?.silent) {
        setFileLoading(true);
        setFileError(null);
      }
      if (!opts?.preserveExisting) {
        // Keep the previous file content rendered during fast local IPC loads to prevent blank-frame flicker.
        fileStampRef.current = null;
      } else if (opts?.forceSource && !opts?.fromHistory) {
        setPreviewMode(false);
      }

      try {
        const data = await bridge.readWorkspaceFile(targetCwd, relPath);
        if (fileSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        cacheLoadedFile(targetCwd, data);
        fileStampRef.current = { path: data.path, stamp: data.stamp ?? null };
        if (!opts?.preserveExisting) {
          setPreviewMode(resolveInitialPreviewMode(relPath, opts?.forceSource, opts?.fromHistory));
        }
        if (isSameFileContent(fileContentRef.current, data) && fileErrorRef.current === null) {
          return;
        }
        clearJavaLookups();
        setFileContent(data);
        setFileError(null);
      } catch (err) {
        if (fileSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        fileStampRef.current = { path: relPath, stamp: null };
        if (!opts?.preserveExisting) {
          setFileContent(null);
        }
        setFileError(formatError(err));
      } finally {
        if (fileSeqRef.current === seq && activeCwdRef.current === targetCwd) {
          fileLoadingRef.current = false;
          setFileLoading(false);
        }
      }
    },
    [cacheLoadedFile, resolveInitialPreviewMode],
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
          setDirEntries((prev) =>
            updateDirEntriesBounded(prev, "", entries, expandedDirsRef.current),
          );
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
            setDirEntries((prev) =>
              updateDirEntriesBounded(prev, dir, entries, expandedDirsRef.current),
            );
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
      const currentSelected = selectedPathRef.current;
      if (opts?.includeSelectedFile && currentSelected && !draftsRef.current[currentSelected]?.dirty) {
        tasks.push(loadFile(currentSelected, { preserveExisting: true }));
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
    const prevCwd = initializedCwd.current;
    if (prevCwd === tab.cwd) return;
    if (prevCwd) {
      fileViewerCache.clearCwd(prevCwd);
      fileViewStateStore.clearMatching((k) => k.includes(`:${prevCwd}:`));
    }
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
    setTreeHidden(false);
    setDraftsByPath({});
    draftsRef.current = {};
    pendingSaves.current.clear();
    resolvingSeqRef.current += 1;
    resolvingConflictRef.current = false;
    setResolvingConflict(false);
    previewModeByPathRef.current.clear();
    setPreviewMode(true);
    setHighlightLines(null);
    setBlameEnabledByPath({});
    setBlameCacheByPath({});
    setBlameLoadingPath(null);
    blameSeqRef.current += 1;
    blamePathSeqRef.current.clear();
    blameInFlightRef.current.clear();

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
    () => countTurnEnds(tab.chat.items),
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
      refreshGitStatuses();
      void refreshTree({ includeSelectedFile: true });
    }
  }, [tab.id, tab.chat.status, turnEndCount, refreshGitStatuses, refreshTree, active]);

  // Lightweight metadata-stamp probe (mtime + size + inode) for fast external/AI file updates.
  const probeWorkspaceChanges = useCallback(async () => {
    const targetCwd = activeCwdRef.current;
    if (!targetCwd || probingRef.current || !bridge.workspaceFileStamps) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

    probingRef.current = true;
    try {
      const currentPath = selectedPathRef.current;
      const watchFile = currentPath && !isVirtualDependencyPath(currentPath) ? currentPath : null;
      const hidden = showHiddenRef.current;
      const watchedDirs = [
        "",
        ...Object.keys(expandedDirsRef.current).filter(
          (dir) => expandedDirsRef.current[dir] && (hidden || !hasHiddenSegment(dir)),
        ),
      ];
      const relPaths = watchFile ? [watchFile, ...watchedDirs] : watchedDirs;
      const observedFile = fileStampRef.current;
      const stamps = await bridge.workspaceFileStamps(targetCwd, relPaths);
      if (activeCwdRef.current !== targetCwd) return;

      let detectedWorkspaceChange = false;
      if (watchFile && selectedPathRef.current === watchFile && !fileLoadingRef.current &&
          fileStampRef.current === observedFile && !pendingSaves.current.has(watchFile)) {
        const nextFileStamp = stamps[0] ?? null;
        const prev = fileStampRef.current;
        if (!prev || prev.path !== watchFile) {
          fileStampRef.current = { path: watchFile, stamp: nextFileStamp };
        } else if (prev.stamp !== nextFileStamp) {
          detectedWorkspaceChange = true;
          fileStampRef.current = { path: watchFile, stamp: nextFileStamp };
          if (draftsRef.current[watchFile]?.dirty) {
            setDraftsByPath((cur) => {
              const existing = cur[watchFile];
              if (!existing || existing.externalConflict) return cur;
              return { ...cur, [watchFile]: { ...existing, externalConflict: true } };
            });
          } else {
            void loadFile(watchFile, { preserveExisting: true, silent: true });
          }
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
        detectedWorkspaceChange = true;
        const gen = treeGenRef.current;
        clearJavaLookups();
        await Promise.all(
          changedDirs.map((dir) =>
            bridge
              .listWorkspaceDir(targetCwd, dir, hidden)
              .then((entries) => {
                if (treeGenRef.current !== gen || activeCwdRef.current !== targetCwd) return;
                setDirEntries((prev) =>
                  updateDirEntriesBounded(prev, dir, entries, expandedDirsRef.current),
                );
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
      if (detectedWorkspaceChange && activeCwdRef.current === targetCwd) {
        refreshGitStatuses();
      }
    } catch {
      // Ignore transient stat failures; next poll or manual refresh will recover.
    } finally {
      probingRef.current = false;
    }
  }, [loadFile, refreshGitStatuses]);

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
            setDirEntries((prev) =>
              updateDirEntriesBounded(prev, entry.path, entries, expandedDirsRef.current),
            );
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
        column?: number;
        endLine?: number;
        openFile?: boolean;
        preloaded?: WorkspaceFileContent;
        fromHistory?: boolean;
      },
    ) => {
      const targetCwd = activeCwdRef.current;
      if (!targetCwd || !relPath) return;

      const rawNorm = relPath.replaceAll("\\", "/");
      const normalized =
        isVirtualDependencyPath(rawNorm) || isExternalFilePath(rawNorm)
          ? rawNorm
          : rawNorm.replace(/^\.\/+/, "").replace(/^\/+/, "");
      if (!normalized) return;
      const virtual = isVirtualDependencyPath(normalized) || isExternalFilePath(normalized);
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
          setHighlightLines({ start: opts.line, column: opts.column, end, seq, ...(!opts.fromHistory ? { flash: true } : {}) });
        } else {
          setHighlightLines(null);
        }
        if (opts?.preloaded) {
          const preloadedSeq = ++fileSeqRef.current;
          fileLoadingRef.current = false;
          cacheLoadedFile(targetCwd, opts.preloaded);
          const preloadedStamp = opts.preloaded.stamp ?? null;
          fileStampRef.current = {
            path: opts.preloaded.path,
            stamp: preloadedStamp,
          };
          setFileError(null);
          setFileLoading(false);
          const forceSource = !defaultPreviewModeForReveal({
            line: opts.line,
            fromHistory: opts.fromHistory,
          });
          setPreviewMode(resolveInitialPreviewMode(normalized, forceSource, opts.fromHistory));
          setFileContent(opts.preloaded);
          if (!virtual && preloadedStamp !== null && bridge.workspaceFileStamps) {
            void bridge
              .workspaceFileStamps(targetCwd, [normalized])
              .then((stamps) => {
                if (fileSeqRef.current !== preloadedSeq || activeCwdRef.current !== targetCwd) return;
                const liveStamp = stamps[0] ?? null;
                if (liveStamp !== preloadedStamp) {
                  void loadFile(normalized, { preserveExisting: true, silent: true });
                }
              })
              .catch(() => {
                // Ignore transient stat failures; polling will catch updates.
              });
          }
        } else {
          const forceSource = !defaultPreviewModeForReveal({
            line: opts?.line,
            fromHistory: opts?.fromHistory,
          });
          void loadFile(normalized, {
            preserveExisting: fileContentRef.current?.path === normalized,
            forceSource,
            fromHistory: Boolean(opts?.fromHistory),
          });
        }
      }

      if (virtual) return;
      const gen = treeGenRef.current;
      const dirsToLoad = uncachedRevealDirs(
        ancestors,
        dirEntriesRef.current,
        rootLoadingRef.current,
      );
      if (dirsToLoad.length > 0) {
        await Promise.all(
          dirsToLoad.map((dir) => loadDirectory(dir, gen, targetCwd, effectiveHidden)),
        );
      }
      if (activeCwdRef.current === targetCwd) {
        setTreeScrollSeq((prev) => prev + 1);
      }
    },
    [cacheLoadedFile, loadDirectory, loadFile, resolveInitialPreviewMode],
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
          ...(fileRevealRequest.restoreSelectionStartOffset !== undefined
            ? { selectionStartOffset: fileRevealRequest.restoreSelectionStartOffset }
            : {}),
          ...(fileRevealRequest.restoreSelectionEndOffset !== undefined
            ? { selectionEndOffset: fileRevealRequest.restoreSelectionEndOffset }
            : {}),
          seq: fileRevealRequest.seq,
        }
      : null;

    if (fileRevealRequest.fromTree) {
      const path = fileRevealRequest.path;
      selectedPathRef.current = path;
      setSelectedPath(path);
      if (!isVirtualDependencyPath(path) && !isExternalFilePath(path)) {
        setTreeSelectedPath(path);
      }
      if (fileRevealRequest.line !== undefined && fileRevealRequest.line > 0) {
        const seq = ++lineHighlightSeqRef.current;
        const end =
          fileRevealRequest.endLine !== undefined && fileRevealRequest.endLine >= fileRevealRequest.line
            ? fileRevealRequest.endLine
            : fileRevealRequest.line;
        setHighlightLines({ start: fileRevealRequest.line, column: fileRevealRequest.column, end, seq, flash: !fileRevealRequest.fromHistory });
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
        column: fileRevealRequest.column,
        endLine: fileRevealRequest.endLine,
        openFile: true,
        fromHistory: Boolean(fileRevealRequest.fromHistory),
        ...(preloaded ? { preloaded } : {}),
      });
      if (forceSource && !fileRevealRequest.fromHistory) {
        setPreviewMode(false);
      }
      setPendingHistoryRestore(historyRestore);
    }
  }, [fileRevealRequest, tab.cwd, revealFileInTree, loadFile]);

  const loadBlame = useCallback(
    (relPath: string, opts?: { silentError?: boolean }): Promise<void> => {
      const targetCwd = activeCwdRef.current;
      const blameFn = bridge.gitFileBlame;
      if (!targetCwd || !blameFn) return Promise.resolve();
      const currentAtStart = fileContentRef.current;
      const versionKey =
        currentAtStart?.path === relPath
          ? `${currentAtStart.stamp ?? ""}:${currentAtStart.size}:${currentAtStart.content?.length ?? 0}`
          : "unknown";
      const inFlight = blameInFlightRef.current.get(relPath);
      if (inFlight && inFlight.versionKey === versionKey) return inFlight.promise;

      const epoch = blameSeqRef.current;
      const pathSeq = (blamePathSeqRef.current.get(relPath) ?? 0) + 1;
      blamePathSeqRef.current.set(relPath, pathSeq);
      if (selectedPathRef.current === relPath) setBlameLoadingPath(relPath);

      const token = Symbol("blame-load");
      const promise = (async () => {
        try {
          const ranges = await blameFn(targetCwd, relPath);
          if (
            blameSeqRef.current !== epoch ||
            blamePathSeqRef.current.get(relPath) !== pathSeq ||
            activeCwdRef.current !== targetCwd
          ) {
            return;
          }
          const current = fileContentRef.current;
          const stamp = current?.path === relPath ? (current.stamp ?? null) : null;
          const contentKey =
            current?.path === relPath && current.content !== null
              ? `${current.size}:${current.content.length}`
              : "";
          setBlameCacheByPath((prev) => {
            const next: Record<
              string,
              { stamp: string | null; contentKey: string; ranges: GitBlameRange[] }
            > = {};
            for (const [k, v] of Object.entries(prev)) {
              if (k !== relPath) next[k] = v;
            }
            next[relPath] = { stamp, contentKey, ranges };
            const keys = Object.keys(next);
            while (keys.length > MAX_BLAME_CACHE_ENTRIES) {
              const oldest = keys.shift();
              if (oldest !== undefined) delete next[oldest];
            }
            return next;
          });
        } catch (err) {
          if (
            blameSeqRef.current !== epoch ||
            blamePathSeqRef.current.get(relPath) !== pathSeq ||
            activeCwdRef.current !== targetCwd
          ) {
            return;
          }
          setBlameEnabledByPath((prev) => ({ ...prev, [relPath]: false }));
          if (!opts?.silentError) {
            showToast(formatError(err), "warn");
          }
        } finally {
          if (blamePathSeqRef.current.get(relPath) === pathSeq) {
            setBlameLoadingPath((prev) => (prev === relPath ? null : prev));
          }
          const entry = blameInFlightRef.current.get(relPath);
          if (entry?.token === token) blameInFlightRef.current.delete(relPath);
        }
      })();
      blameInFlightRef.current.set(relPath, { versionKey, token, promise });
      return promise;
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
      !isVirtualDependencyPath(selectedPath) &&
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
    } else {
      setBlameCacheByPath((prev) => {
        if (!(selectedPath in prev)) return prev;
        const updated = { ...prev };
        delete updated[selectedPath];
        return updated;
      });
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

  const handleDismissJumpHighlight = useCallback(() => {
    setHighlightLines((prev) => (prev?.flash && prev.start === prev.end ? null : prev));
  }, []);

  const handleRefresh = useCallback(() => {
    clearJavaLookups();
    if (tab.cwd) fileViewerCache.clearCwd(tab.cwd);
    refreshGitStatuses();
    void refreshTree({ includeSelectedFile: true });
    if (selectedPath && blameEnabledByPath[selectedPath] && canBlame) {
      void loadBlame(selectedPath);
    }
    if (trimmedSearch && tab.cwd) {
      void runSearch(trimmedSearch, showHiddenRef.current);
    }
  }, [blameEnabledByPath, canBlame, loadBlame, refreshGitStatuses, refreshTree, runSearch, selectedPath, tab.cwd, trimmedSearch]);

  const handleCopyPath = useCallback(async () => {
    const rawPath = fileContent?.path ?? selectedPath;
    if (!rawPath) return;
    const parsedJar = parseJarFilePath(rawPath);
    const pathToCopy = parsedJar
      ? `${parsedJar.jarName}!${parsedJar.entryPath}`
      : displayVirtualFilePath(rawPath);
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
      const parsedJar = parseJarFilePath(file.path);
      const fullPath = parsedJar
        ? `${parsedJar.jarName}!${parsedJar.entryPath}`
        : displayVirtualFilePath(file.path);
      const isVirtual = isVirtualDependencyPath(file.path) || isExternalFilePath(file.path);
      const status = isVirtual
        ? undefined
        : gitFileStatuses[normalizeWorkspaceRelPath(file.path)];
      const isDirty = Boolean(draftsByPath[file.path]?.dirty);
      return {
        id: file.path,
        label: info.label,
        labelClassName: status ? gitStatusFileNameClass(status) : undefined,
        secondaryLabel: info.secondaryLabel,
        title: status ? `${fullPath} · ${gitStatusLabel(status)}` : fullPath,
        status: isDirty ? (
          <span
            title={msg("未保存")}
            aria-label={msg("未保存")}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue"
          />
        ) : undefined,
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
        onClose: () => {
          useApp.getState().closeFileTab(tab.id, file.path);
        },
      };
    });
  }, [draftsByPath, gitFileStatuses, openFileTabs, tab.id]);

  const activeFileGitStatus = useMemo<GitFileStatus | null>(() => {
    const path = fileContent?.path ?? selectedPath;
    if (!path || isVirtualDependencyPath(path) || isExternalFilePath(path)) return null;
    return gitFileStatuses[normalizeWorkspaceRelPath(path)] ?? null;
  }, [fileContent?.path, gitFileStatuses, selectedPath]);

  const activeDraft = selectedPath ? draftsByPath[selectedPath] : undefined;

  const handleDraftChange = useCallback((nextText: string) => {
    const path = selectedPathRef.current;
    const current = fileContentRef.current;
    if (!path || !current || current.path !== path || current.content === null) return;
    setDraftsByPath((prev) => {
      const draft = editFileDraft(prev[path], current.content!, current.stamp ?? null, nextText);
      if (draft) return { ...prev, [path]: draft };
      if (!(path in prev)) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
  }, []);

  const handleSaveFile = useCallback(
    async (force = false) => {
      const targetCwd = activeCwdRef.current;
      const path = selectedPathRef.current;
      const current = fileContentRef.current;
      if (!targetCwd || !path || !current || current.path !== path || !bridge.writeWorkspaceFile) return;
      if (pendingSaves.current.has(path)) return;
      const draft = draftsRef.current[path];
      if (!draft || (!draft.dirty && !force)) return;

      const diskContent = applyLineEnding(draft.text, draft.eol);
      pendingSaves.current.set(path, draft);
      setDraftsByPath((prev) => ({ ...prev, [path]: { ...prev[path], saving: true } }));
      try {
        const result = await bridge.writeWorkspaceFile(
          targetCwd,
          path,
          diskContent,
          force ? null : draft.baseStamp,
        );
        if (pendingSaves.current.get(path) !== draft || activeCwdRef.current !== targetCwd) return;
        const updated: WorkspaceFileContent = {
          ...current,
          content: diskContent,
          size: result.size,
          stamp: result.stamp ?? null,
        };
        cacheLoadedFile(targetCwd, updated);
        if (selectedPathRef.current === path) {
          // Discard any reads started against the previous version.
          fileSeqRef.current += 1;
          fileLoadingRef.current = false;
          setFileLoading(false);
          setFileError(null);
          fileStampRef.current = { path, stamp: updated.stamp ?? null };
          setFileContent(updated);
        }
        setDraftsByPath((prev) => {
          if (!(path in prev)) return prev;
          const remaining = finishFileSave(prev[path], draft.text, result.stamp);
          if (remaining) return { ...prev, [path]: remaining };
          const next = { ...prev };
          delete next[path];
          return next;
        });
        clearJavaLookups();
        refreshGitStatuses();
        showToast(msg("已保存"), "info");
      } catch (err) {
        if (pendingSaves.current.get(path) !== draft || activeCwdRef.current !== targetCwd) return;
        const conflict = isFileConflictError(err);
        setDraftsByPath((prev) => {
          const existing = prev[path];
          if (!existing) return prev;
          const next = { ...prev };
          if (!existing.dirty && !existing.externalConflict && !conflict) delete next[path];
          else next[path] = { ...existing, saving: false, externalConflict: existing.externalConflict || conflict };
          return next;
        });
        if (conflict) {
          showToast(msg("文件已在外部修改"), "warn");
        } else {
          showToast(msg("保存失败：{error}", { error: formatError(err) }), "error");
        }
      } finally {
        if (pendingSaves.current.get(path) === draft) pendingSaves.current.delete(path);
      }
    },
    [cacheLoadedFile, refreshGitStatuses, showToast],
  );

  const reloadDiskAndClearDraft = useCallback(
    async (mode: "discard" | "reload") => {
      const targetCwd = activeCwdRef.current;
      const path = selectedPathRef.current;
      if (!targetCwd || !path || resolvingConflictRef.current) return;
      const token = ++resolvingSeqRef.current;
      resolvingConflictRef.current = true;
      setResolvingConflict(true);
      // Invalidate background file reads started before this reload.
      fileSeqRef.current += 1;
      try {
        await reloadDiskThenClearDraft({
          readDisk: () => bridge.readWorkspaceFile(targetCwd, path),
          applyLoadedContent: (data) => {
            if (resolvingSeqRef.current !== token || activeCwdRef.current !== targetCwd) return;
            cacheLoadedFile(targetCwd, data);
            if (selectedPathRef.current !== path) return;
            fileStampRef.current = { path, stamp: data.stamp ?? null };
            fileLoadingRef.current = false;
            setFileLoading(false);
            setFileError(null);
            setFileContent(data);
          },
          clearDraft: () => {
            if (resolvingSeqRef.current !== token || activeCwdRef.current !== targetCwd) return;
            setDraftsByPath((prev) => {
              if (!(path in prev)) return prev;
              const next = { ...prev };
              delete next[path];
              return next;
            });
          },
          onError: (err) => {
            if (resolvingSeqRef.current !== token || activeCwdRef.current !== targetCwd) return;
            showToast(
              mode === "reload"
                ? msg("重新加载失败：{error}", { error: formatError(err) })
                : msg("放弃修改失败：{error}", { error: formatError(err) }),
              "error",
            );
          },
        });
      } finally {
        if (resolvingSeqRef.current === token) {
          resolvingConflictRef.current = false;
          setResolvingConflict(false);
        }
      }
    },
    [cacheLoadedFile, showToast],
  );

  const handleDiscardDraft = useCallback(() => {
    void reloadDiskAndClearDraft("discard");
  }, [reloadDiskAndClearDraft]);

  const handleReloadFromDisk = useCallback(() => {
    void reloadDiskAndClearDraft("reload");
  }, [reloadDiskAndClearDraft]);

  const { isTreeVisible, canCollapseTree } = resolveFileTreeVisibility({
    isWide,
    treeHidden,
    hasSelectedFile: selectedPath !== null,
  });

  useEffect(() => {
    if (layout === "narrow" && selectedPath === null && treeHidden) {
      setTreeHidden(false);
    }
  }, [layout, selectedPath, treeHidden]);

  useLayoutEffect(() => {
    const target = pendingTreeFocusRef.current;
    if (!target) return;
    if (target === "expand" && !isTreeVisible) {
      pendingTreeFocusRef.current = null;
      restoreTreeBtnRef.current?.focus();
    } else if (target === "collapse" && isTreeVisible) {
      pendingTreeFocusRef.current = null;
      collapseTreeBtnRef.current?.focus();
    }
  }, [isTreeVisible]);

  const handleToggleSort = useCallback(
    () => setSortOrder((prev) => (prev === "asc" ? "desc" : "asc")),
    [],
  );
  const handleToggleHidden = useCallback(() => setShowHidden((prev) => !prev), []);
  const handleCollapseAll = useCallback(() => {
    expandedDirsRef.current = {};
    setExpandedDirs({});
    setDirEntries((prev) => {
      const next: Record<string, WorkspaceFileEntry[]> = {};
      if ("" in prev) next[""] = prev[""];
      return next;
    });
  }, []);
  const handleSearchClear = useCallback(() => setSearchQuery(""), []);
  const handleCompositionStart = useCallback(() => {
    imeGuard.onCompositionStart();
    setIsComposing(true);
  }, [imeGuard]);
  const handleCompositionEnd = useCallback(() => {
    imeGuard.onCompositionEnd();
    setIsComposing(false);
  }, [imeGuard]);
  const handleTreeRevealInFinder = useCallback(
    (entry: WorkspaceFileEntry) => {
      void handleRevealInFinder(entry);
    },
    [handleRevealInFinder],
  );
  const handleTreeCopyEntryPath = useCallback(
    (entry: WorkspaceFileEntry, kind: "relative" | "absolute") => {
      void handleCopyEntryPath(entry, kind);
    },
    [handleCopyEntryPath],
  );
  const handleStartTreeResize = useCallback(
    (event: { clientX: number; preventDefault(): void }) => {
      if (!rootRef.current) return;
      const maxTreeWidth = Math.max(MIN_TREE_WIDTH, Math.min(520, rootRef.current.clientWidth - MIN_VIEWER_WIDTH));
      startColumnDrag(event, {
        startWidth: Math.min(treeWidth, maxTreeWidth),
        direction: 1,
        min: MIN_TREE_WIDTH,
        max: maxTreeWidth,
        onChange: (w) => setDragTreeWidth(w),
        onEnd: (w, _overshoot, moved) => {
          setDragTreeWidth(null);
          if (moved) setStoredTreeWidth(w);
        },
      });
    },
    [treeWidth],
  );
  const handleResetTreeWidth = useCallback(() => setStoredTreeWidth(DEFAULT_TREE_WIDTH), []);
  const handleHistoryRestoreApplied = useCallback((seq: number) => {
    setPendingHistoryRestore((prev) => (prev?.seq === seq ? null : prev));
  }, []);
  const handleCollapseTree = useCallback(() => {
    if (typeof document !== "undefined" && document.activeElement === collapseTreeBtnRef.current) {
      pendingTreeFocusRef.current = "expand";
    }
    setTreeHidden(true);
  }, []);
  const handleExpandTree = useCallback(() => {
    if (typeof document !== "undefined" && document.activeElement === restoreTreeBtnRef.current) {
      pendingTreeFocusRef.current = "collapse";
    }
    setTreeHidden(false);
  }, []);
  const handleToggleWrap = useCallback(() => setWrapLines((prev) => !prev), []);
  const handleViewerCopyPath = useCallback(() => {
    void handleCopyPath();
  }, [handleCopyPath]);
  const handleViewerRevealInFinder = useCallback(() => {
    void handleRevealCurrentFileInFinder();
  }, [handleRevealCurrentFileInFinder]);
  const handleViewerRetry = useCallback(() => {
    if (selectedPathRef.current) void loadFile(selectedPathRef.current);
  }, [loadFile]);
  const handleViewerSave = useCallback(
    (force?: boolean) => {
      void handleSaveFile(Boolean(force));
    },
    [handleSaveFile],
  );

  const treePanel = (
    <FileTreePanel
      cwd={tab.cwd}
      isWide={isWide}
      treeWidth={treeWidth}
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
      gitFileStatuses={gitFileStatuses}
      gitDirStatuses={gitDirStatuses}
      refreshing={refreshing}
      onToggleSort={handleToggleSort}
      onToggleHidden={handleToggleHidden}
      onCollapseAll={handleCollapseAll}
      onLocateSelected={handleLocateSelected}
      onRefresh={handleRefresh}
      treeScrollSeq={treeScrollSeq}
      onSearchChange={setSearchQuery}
      onSearchClear={handleSearchClear}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      isImeEvent={imeGuard.isImeEvent}
      onSelectEntry={handleSelectEntry}
      onOpenEntryInTab={handleOpenEntryInTab}
      onRevealInFinder={handleTreeRevealInFinder}
      onCopyEntryPath={handleTreeCopyEntryPath}
      onStartResize={isWide ? handleStartTreeResize : undefined}
      onResetTreeWidth={handleResetTreeWidth}
      onCollapseTree={canCollapseTree ? handleCollapseTree : undefined}
      visible={active && isTreeVisible}
      treeControlsId={treeContainerId}
      collapseButtonRef={collapseTreeBtnRef}
    />
  );

  const [gutterHunks, setGutterHunks] = useState<{ key: string; hunks: GitDiffHunk[]; truncated: boolean } | null>(null);
  const activeGutterDiffKey =
    active &&
    tab.cwd &&
    selectedPath &&
    fileContent &&
    fileContent.path === selectedPath &&
    !fileContent.isBinary &&
    !fileContent.isImage &&
    !fileContent.truncated &&
    !isExternalFilePath(selectedPath) &&
    !isVirtualDependencyPath(selectedPath) &&
    activeFileGitStatus &&
    activeFileGitStatus !== "deleted"
      ? `${tab.cwd}::${selectedPath}::${activeFileGitStatus}::${fileContent.stamp ?? ""}::${gitRepoRelPaths.join(",")}`
      : null;

  useEffect(() => {
    if (!activeGutterDiffKey || !tab.cwd || !selectedPath || !activeFileGitStatus) {
      setGutterHunks(null);
      return;
    }
    const repoInfo = resolveRepoForWorkspaceFile(selectedPath, gitRepoRelPaths.length > 0 ? gitRepoRelPaths : ["."]);
    if (!repoInfo) {
      setGutterHunks(null);
      return;
    }
    let cancelled = false;
    const isUntracked = activeFileGitStatus === "untracked";
    const loadGutterDiff = async () => {
      try {
        let diff = await bridge.gitFileDiff(tab.cwd!, repoInfo.repoRelPath, repoInfo.filePath, false, isUntracked);
        if (!cancelled && diff.hunks.length === 0 && !isUntracked) {
          // Fall back to staged diff when all changes for this file are staged.
          diff = await bridge.gitFileDiff(tab.cwd!, repoInfo.repoRelPath, repoInfo.filePath, true, false);
        }
        if (!cancelled) {
          setGutterHunks({ key: activeGutterDiffKey, hunks: diff.hunks, truncated: diff.isTruncated });
        }
      } catch {
        if (!cancelled) setGutterHunks(null);
      }
    };
    void loadGutterDiff();
    return () => {
      cancelled = true;
    };
  }, [activeFileGitStatus, activeGutterDiffKey, gitRepoRelPaths, selectedPath, tab.cwd]);

  const activeGutterDiffModel = useMemo<FileGutterDiffModel | null>(() => {
    if (!activeGutterDiffKey || !gutterHunks || gutterHunks.key !== activeGutterDiffKey || gutterHunks.hunks.length === 0) {
      return null;
    }
    if (gutterHunks.truncated && activeFileGitStatus === "untracked" && fileContent?.content) {
      return draftGutterMarkers([], normalizeToLf(fileContent.content));
    }
    return computeFileGutterMarkers(gutterHunks.hunks, gutterHunks.truncated);
  }, [activeFileGitStatus, activeGutterDiffKey, fileContent, gutterHunks]);

  const handleOpenFileInReview = useCallback(() => {
    if (!selectedPath) return;
    useApp.getState().openReviewInWorkbench({
      tabId: tab.id,
      filePath: selectedPath,
      scopeHint: "all",
    });
  }, [selectedPath, tab.id]);

  const viewerPanel = (
    <FileViewerPanel
      selectedPath={selectedPath}
      fileContent={fileContent}
      fileGitStatus={activeFileGitStatus}
      gutterDiffModel={activeGutterDiffModel}
      onOpenFileDiff={activeGutterDiffModel ? handleOpenFileInReview : undefined}
      loading={fileLoading}
      error={fileError}
      wrapLines={wrapLines}
      markdownPreview={previewMode}
      previewMode={previewMode}
      copiedPath={copiedPath}
      highlightLines={highlightLines}
      treeVisible={isTreeVisible}
      cwd={tab.cwd}
      tabId={tab.id}
      rightTabId={workbenchTabId}
      pendingHistoryRestore={pendingHistoryRestore}
      onHistoryRestoreApplied={handleHistoryRestoreApplied}
      active={active}
      onToggleTree={handleExpandTree}
      treeControlsId={treeContainerId}
      restoreTreeButtonRef={restoreTreeBtnRef}
      onOpenFullscreen={!isWide && !fullscreen ? onRequestFullscreen : undefined}
      onToggleWrap={handleToggleWrap}
      onToggleMarkdownPreview={handleTogglePreviewMode}
      onTogglePreview={handleTogglePreviewMode}
      onCopyPath={handleViewerCopyPath}
      onRevealInFinder={bridge.revealInFinder ? handleViewerRevealInFinder : undefined}
      onSelectLine={handleSelectLine}
      onJumpToLine={handleJumpToLine}
      onDismissJumpHighlight={handleDismissJumpHighlight}
      onRetry={selectedPath ? handleViewerRetry : undefined}
      blameOpen={activeBlameOpen}
      blameLoading={Boolean(selectedPath && blameLoadingPath === selectedPath)}
      blameRanges={activeBlameEntry?.ranges ?? null}
      canBlame={canBlame}
      onToggleBlame={handleToggleBlame}
      onRefreshBlame={handleRefreshBlame}
      draftText={activeDraft?.text}
      draftEol={activeDraft?.eol}
      dirty={Boolean(activeDraft?.dirty)}
      saving={activeDraft?.saving}
      resolvingConflict={resolvingConflict}
      externalConflict={Boolean(activeDraft?.externalConflict)}
      onDraftChange={handleDraftChange}
      onSave={handleViewerSave}
      onDiscardDraft={handleDiscardDraft}
      onReloadFromDisk={handleReloadFromDisk}
    />
  );

  return (
    <div ref={rootRef} data-find-scope="files" className={`flex h-full min-h-0 min-w-0 flex-1 bg-canvas ${isWide ? "" : "flex-col"}`}>
      <div
        id={treeContainerId}
        hidden={!isTreeVisible}
        style={isWide ? { maxWidth: `calc(100% - ${MIN_VIEWER_WIDTH}px)` } : undefined}
        className={
          !isTreeVisible
            ? "hidden"
            : isWide
              ? "flex min-h-0 shrink-0"
              : "flex h-[40%] min-h-36 max-h-64 shrink-0 flex-col border-b border-line"
        }
      >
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
}, (prev, next) => {
  if (
    prev.workbenchTabId !== next.workbenchTabId ||
    prev.fileTabs !== next.fileTabs ||
    prev.fileRevealRequest !== next.fileRevealRequest ||
    prev.active !== next.active ||
    prev.fullscreen !== next.fullscreen ||
    prev.onRequestFullscreen !== next.onRequestFullscreen
  ) {
    return false;
  }
  if (prev.tab === next.tab) return true;
  if (
    prev.tab.id !== next.tab.id ||
    prev.tab.cwd !== next.tab.cwd ||
    prev.tab.chat.status !== next.tab.chat.status
  ) {
    return false;
  }
  if (prev.tab.chat.items === next.tab.chat.items) return true;
  if (prev.tab.chat.items.length === next.tab.chat.items.length) return true;
  return countTurnEnds(prev.tab.chat.items) === countTurnEnds(next.tab.chat.items);
});
