import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  ExternalDependencyEntry,
  QuickOpenContext,
  WorkspaceFileEntry,
  WorkspaceTextMatch,
} from "../bridge/types";
import { extractSessionFilePaths, isExternalFilePath, isVirtualDependencyPath } from "./file-path-resolver";
import { useImeGuard } from "./ime";
import { IconSearch, IconX } from "./Icons";
import { FileTypeBadge } from "./FileTypeBadge";
import { msg } from "../locale";

export type FilePickerMode = "files" | "text";

export type PickerProps = {
  cwd: string;
  tabId: string;
  choices?: WorkspaceFileEntry[];
  onChoose?: (entry: WorkspaceFileEntry) => void;
  onClose: () => void;
};

export interface ParsedQuickOpenQuery {
  query: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export type QuickOpenItem =
  | { kind: "workspace"; entry: WorkspaceFileEntry }
  | { kind: "external"; entry: ExternalDependencyEntry }
  | { kind: "text"; match: WorkspaceTextMatch };

const FILE_SEARCH_DEBOUNCE_MS = 140;
const TEXT_SEARCH_DEBOUNCE_MS = 180;

export function parseQuickOpenQuery(raw: string): ParsedQuickOpenQuery {
  const trimmed = raw.trim();
  if (!trimmed) return { query: "" };
  const lineSuffix = trimmed.match(/^(.*?):(\d+)(?:(?::(\d+))|(?:-(\d+)))?$/);
  if (lineSuffix && lineSuffix[1].trim().length > 0) {
    const line = Number.parseInt(lineSuffix[2], 10);
    const column = Number(lineSuffix[3]);
    const endLine = lineSuffix[4] ? Number.parseInt(lineSuffix[4], 10) : undefined;
    if (Number.isSafeInteger(line) && line > 0) {
      return {
        query: lineSuffix[1].trim(),
        line,
        ...(Number.isSafeInteger(column) && column > 0 ? { column } : {}),
        endLine: endLine && Number.isSafeInteger(endLine) && endLine >= line ? endLine : undefined,
      };
    }
  }
  return { query: trimmed };
}

export function shouldIncludeHiddenForQuery(query: string): boolean {
  return query.startsWith(".") || query.includes("/.");
}

export function formatExternalEntryLocation(entry: ExternalDependencyEntry): string {
  const lastSlash = entry.displayPath.lastIndexOf("/");
  if (lastSlash <= 0) return "";
  const parent = entry.displayPath.slice(0, lastSlash);
  return entry.ecosystem === "jvm" ? parent.replaceAll("/", ".") : parent;
}

export function formatExternalEntryFooter(entry: ExternalDependencyEntry): string {
  return `${entry.origin} · ${entry.displayPath}`;
}

const AI_EDIT_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "str_replace_editor",
  "apply_patch",
  "patch_file",
  "create_file",
]);

export function quickOpenKey(item: QuickOpenItem): string {
  return item.kind === "text"
    ? JSON.stringify(["text", item.match.path, item.match.line, item.match.column ?? item.match.matchStart])
    : item.kind + ":" + item.entry.path;
}

export function selectedQuickOpenIndex(items: QuickOpenItem[], key: string | null): number {
  return key ? Math.max(0, items.findIndex((item) => quickOpenKey(item) === key)) : 0;
}

export function quickOpenContext(tabId: string, cwd: string): QuickOpenContext {
  const { fileNavHistories, rightPanels, tabs } = useApp.getState();
  const history = fileNavHistories[tabId];
  const rightPanel = rightPanels[tabId];
  const filePanels = (rightPanel?.tabs ?? [])
    .filter((t) => t.kind === "files")
    .sort((a, b) => (a.id === rightPanel?.activeId ? -1 : b.id === rightPanel?.activeId ? 1 : 0));
  const recent = [...new Set([
    ...filePanels.map((p) => p.fileRevealRequest?.path),
    ...(history?.entries.slice(0, history.index + 1).reverse().map((e) => e.path) ?? []),
    ...(history?.entries.slice(history.index + 1).map((e) => e.path) ?? []),
    ...filePanels.flatMap((p) => p.fileTabs?.map((e) => e.path).reverse() ?? []),
  ].filter((p): p is string => !!p && !isExternalFilePath(p) && !isVirtualDependencyPath(p)))];
  const edits: string[] = [];
  for (const item of (tabs[tabId]?.chat.items ?? []).slice(-100).reverse()) {
    if (item.kind !== "assistant") continue;
    for (const block of [...item.blocks].reverse()) {
      if (block.kind !== "tool" || block.status === "error") continue;
      const input = block.input;
      if (Array.isArray(input.fileChanges)) {
        for (const change of input.fileChanges) {
          if (typeof change?.path === "string") edits.push(change.kind?.move_path || change.kind?.movePath || change.path);
        }
      } else if (AI_EDIT_TOOL_NAMES.has(block.name.toLowerCase())) {
        const path = input.file_path ?? input.path ?? input.target_file ?? input.TargetFile ?? input.notebook_path;
        if (typeof path === "string") edits.push(path);
      }
    }
  }
  return { recent, changed: extractSessionFilePaths([], cwd, edits).slice(0, 100) };
}

export function startPickerSearch<T>(
  delay: number,
  search: (requestId: string) => Promise<T>,
  onResult: (value: T) => void,
  onError: (error: unknown) => void,
): () => void {
  let active = true;
  let pending: string | undefined;
  const timer = setTimeout(async () => {
    pending = crypto.randomUUID();
    try {
      const result = await search(pending);
      if (active) onResult(result);
    } catch (error) {
      if (active) onError(error);
    } finally {
      pending = undefined;
    }
  }, delay);
  return () => {
    active = false;
    clearTimeout(timer);
    if (pending) void bridge.cancelFileSearch?.(pending).catch(() => {});
  };
}

export function FilePicker({ cwd, tabId, choices, onChoose, onClose }: PickerProps) {
  const [mode, setMode] = useState<FilePickerMode>("files");
  const [includeExternal, setIncludeExternal] = useState(true);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [query, setQuery] = useState("");

  const [workspaceResults, setWorkspaceResults] = useState<WorkspaceFileEntry[]>([]);
  const [externalResults, setExternalResults] = useState<ExternalDependencyEntry[]>([]);
  const [textResults, setTextResults] = useState<WorkspaceTextMatch[]>([]);
  const [textTruncated, setTextTruncated] = useState(false);

  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [externalLoading, setExternalLoading] = useState(false);
  const [textLoading, setTextLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const context = useMemo(() => quickOpenContext(tabId, cwd), [tabId, cwd]);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const imeGuard = useImeGuard();
  const [composing, setComposing] = useState(false);

  const trimmed = query.trim();
  const parsedFileQuery = useMemo(() => parseQuickOpenQuery(query), [query]);
  const fileSearchTerm = parsedFileQuery.query;

  const items: QuickOpenItem[] = useMemo(() => {
    if (choices) {
      return choices.map((entry) => ({ kind: "workspace", entry }));
    }
    if (mode === "text") {
      return textResults.map((match) => ({ kind: "text", match }));
    }
    if (!fileSearchTerm) {
      return context.recent.map((path) => ({
        kind: "workspace",
        entry: { name: path.split("/").at(-1)!, path, isDir: false, isHidden: /(^|\/)\./.test(path), size: null },
      }));
    }
    const merged: QuickOpenItem[] = workspaceResults.map((entry) => ({ kind: "workspace", entry }));
    if (includeExternal) {
      for (const entry of externalResults) {
        merged.push({ kind: "external", entry });
      }
    }
    return merged;
  }, [choices, context, externalResults, fileSearchTerm, includeExternal, mode, textResults, workspaceResults]);

  const clampedSelected = selectedQuickOpenIndex(items, selected);
  const activeItem = items[clampedSelected];

  useEffect(() => {
    (inputRef.current ?? listRef.current)?.focus();
  }, []);

  useEffect(() => {
    if (choices || mode !== "files") return;
    setWorkspaceResults([]);
    setSelected(null);
    setError(null);
    const search = bridge?.searchWorkspaceFiles;
    if (!fileSearchTerm || composing || !search) {
      setWorkspaceLoading(false);
      return;
    }
    setWorkspaceLoading(true);
    return startPickerSearch(FILE_SEARCH_DEBOUNCE_MS,
      (requestId) => search(cwd, fileSearchTerm, shouldIncludeHiddenForQuery(fileSearchTerm), false, { ...context, requestId }),
      (entries) => {
        setWorkspaceResults(entries.filter((entry) => !entry.isDir));
        setWorkspaceLoading(false);
      },
      (err) => {
        setError(err instanceof Error ? err.message : String(err));
        setWorkspaceLoading(false);
      });
  }, [choices, composing, context, cwd, fileSearchTerm, mode]);

  useEffect(() => {
    if (choices || mode !== "files") return;
    const search = bridge?.searchExternalDependencies;
    setExternalResults([]);
    if (!includeExternal || !fileSearchTerm || composing || !search) {
      setExternalLoading(false);
      return;
    }
    setExternalLoading(true);
    return startPickerSearch(FILE_SEARCH_DEBOUNCE_MS,
      (requestId) => search(cwd, fileSearchTerm, requestId),
      (entries) => {
        setExternalResults(entries);
        setExternalLoading(false);
      },
      () => setExternalLoading(false));
  }, [choices, composing, cwd, fileSearchTerm, includeExternal, mode]);

  useEffect(() => {
    if (choices || mode !== "text") return;
    setTextResults([]);
    setTextTruncated(false);
    setSelected(null);
    setError(null);
    const search = bridge?.searchWorkspaceText;
    if (!trimmed || composing || !search) {
      setTextLoading(false);
      return;
    }
    setTextLoading(true);
    return startPickerSearch(TEXT_SEARCH_DEBOUNCE_MS,
      (requestId) => search(cwd, query, { caseSensitive, wholeWord, showHidden: false, requestId }),
      (res) => {
        setTextResults(res.matches);
        setTextTruncated(res.truncated);
        setTextLoading(false);
      },
      (err) => {
        setError(err instanceof Error ? err.message : String(err));
        setTextLoading(false);
      });
  }, [caseSensitive, choices, composing, cwd, mode, query, trimmed, wholeWord]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${clampedSelected}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [clampedSelected, items]);

  const openItem = (item: QuickOpenItem | undefined) => {
    if (!item) return;
    onClose();
    if (choices && onChoose && item.kind === "workspace") {
      onChoose(item.entry);
      return;
    }
    if (item.kind !== "text") {
      void useApp.getState().openFileInWorkbench(item.entry.path, {
        tabId,
        knownRelative: true,
        newTab: true,
        line: parsedFileQuery.line,
        column: parsedFileQuery.column,
        endLine: parsedFileQuery.endLine,
      });
    } else {
      void useApp.getState().openFileInWorkbench(item.match.path, {
        tabId,
        knownRelative: true,
        newTab: true,
        line: item.match.line,
        column: item.match.column,
      });
    }
  };

  const switchMode = (nextMode: FilePickerMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    setSelected(null);
    setError(null);
    inputRef.current?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (imeGuard.isImeEvent(event)) return;
    if (["Escape", "ArrowDown", "ArrowUp", "PageDown", "PageUp", "Enter"].includes(event.key)) {
      event.stopPropagation();
    }
    if (!choices && event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      switchMode(mode === "files" ? "text" : "files");
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length > 0) setSelected(quickOpenKey(items[(clampedSelected + 1) % items.length]));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length > 0) {
        setSelected(quickOpenKey(items[(clampedSelected - 1 + items.length) % items.length]));
      }
    } else if (event.key === "PageDown") {
      event.preventDefault();
      if (items.length > 0) setSelected(quickOpenKey(items[Math.min(items.length - 1, clampedSelected + 8)]));
    } else if (event.key === "PageUp") {
      event.preventDefault();
      if (items.length > 0) setSelected(quickOpenKey(items[Math.max(0, clampedSelected - 8)]));
    } else if (event.key === "Enter") {
      event.preventDefault();
      openItem(items[clampedSelected]);
    }
  };

  const isFilesMode = !choices && mode === "files";
  const isTextMode = !choices && mode === "text";

  const emptyText = choices
    ? null
    : isFilesMode
      ? !fileSearchTerm
        ? (items.length ? null : msg("输入文件名、路径或外部类名"))
        : error && items.length === 0
          ? msg("搜索失败：{error}", { error })
          : items.length === 0 && workspaceLoading
            ? msg("搜索中…")
            : items.length === 0 && externalLoading
              ? msg("正在搜索外部依赖…")
              : items.length === 0
                ? msg("没有匹配的文件")
                : null
      : !trimmed
        ? msg("输入要搜索的文本")
        : error
          ? msg("搜索失败：{error}", { error })
          : textLoading
            ? msg("搜索中…")
            : items.length === 0
              ? msg("没有匹配的文本")
              : null;

  const firstExternalIndex = isFilesMode
    ? items.findIndex((item) => item.kind === "external")
    : -1;

  const footerPath = activeItem
    ? activeItem.kind === "workspace"
      ? activeItem.entry.path
      : activeItem.kind === "external"
        ? formatExternalEntryFooter(activeItem.entry)
        : `${activeItem.match.path}:${activeItem.match.line}`
    : "";

  const footerCount =
    !choices && items.length > 0
      ? isTextMode && textTruncated
        ? msg("显示前 {count} 条", { count: items.length })
        : msg("{count} 条结果", { count: items.length })
      : "";

  return (
    <div
      data-modal-overlay="true"
      className="fixed inset-0 z-[100] flex items-start justify-center bg-black/20 px-4 pt-[12vh]"
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={choices ? msg("选择文件") : msg("快速打开文件")}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
        className={`popover-panel flex flex-col overflow-hidden ${
          choices
            ? "max-h-[min(420px,70vh)] w-[min(560px,92vw)]"
            : "max-h-[min(480px,74vh)] w-[min(680px,92vw)]"
        }`}
      >
        {choices ? (
          <div className="shrink-0 px-3.5 pb-1.5 pt-3 text-[12px] text-muted">
            {msg("找到多个匹配的文件，请选择")}
          </div>
        ) : (
          <>
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5">
              <div role="tablist" aria-label={msg("搜索模式")} className="flex items-center gap-1">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "files"}
                  onClick={() => switchMode("files")}
                  className={`rounded-[7px] px-2.5 py-1 text-[12px] transition-colors ${
                    mode === "files"
                      ? "bg-active font-medium text-ink-strong"
                      : "text-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  {msg("文件")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "text"}
                  onClick={() => switchMode("text")}
                  className={`rounded-[7px] px-2.5 py-1 text-[12px] transition-colors ${
                    mode === "text"
                      ? "bg-active font-medium text-ink-strong"
                      : "text-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  {msg("文本")}
                </button>
              </div>
              {isFilesMode && typeof bridge?.searchExternalDependencies === "function" && (
                <button
                  type="button"
                  aria-pressed={includeExternal}
                  title={
                    includeExternal
                      ? msg("切换搜索范围（当前：含外部依赖）")
                      : msg("切换搜索范围（当前：仅项目文件）")
                  }
                  onClick={() => {
                    setIncludeExternal((prev) => !prev);
                    inputRef.current?.focus();
                  }}
                  className={`rounded-[7px] px-2 py-1 text-[11.5px] transition-colors ${
                    includeExternal
                      ? "bg-active/80 text-ink hover:bg-active"
                      : "text-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  {includeExternal ? msg("所有位置") : msg("仅项目")}
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2 border-b border-line/70 px-3.5 py-2.5">
              <IconSearch size={14} className="shrink-0 text-muted" />
              <input
                autoCorrect="off"
                autoCapitalize="off"
                ref={inputRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onCompositionStart={() => {
                  imeGuard.onCompositionStart();
                  setComposing(true);
                }}
                onCompositionEnd={() => {
                  imeGuard.onCompositionEnd();
                  setComposing(false);
                }}
                placeholder={
                  isFilesMode
                    ? msg("按文件名、路径或外部类名搜索")
                    : msg("在工作区文件中搜索文本")
                }
                aria-label={isFilesMode ? msg("搜索文件") : msg("搜索文本")}
                spellCheck={false}
                autoComplete="off"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-muted"
              />
              {isFilesMode && externalLoading && items.length > 0 && (
                <span className="shrink-0 text-[11px] text-subtle">{msg("索引外部依赖…")}</span>
              )}
              {isTextMode && (
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setCaseSensitive((prev) => !prev);
                      inputRef.current?.focus();
                    }}
                    aria-pressed={caseSensitive}
                    title={msg("区分大小写")}
                    aria-label={msg("区分大小写")}
                    className={`flex h-6 w-6 items-center justify-center rounded-md font-mono text-[11px] font-medium transition-colors hover:bg-hover hover:text-ink ${
                      caseSensitive ? "bg-active text-ink" : "text-muted"
                    }`}
                  >
                    Aa
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWholeWord((prev) => !prev);
                      inputRef.current?.focus();
                    }}
                    aria-pressed={wholeWord}
                    title={msg("全词匹配")}
                    aria-label={msg("全词匹配")}
                    className={`flex h-6 w-6 items-center justify-center rounded-md font-mono text-[11px] font-medium transition-colors hover:bg-hover hover:text-ink ${
                      wholeWord ? "bg-active text-ink" : "text-muted"
                    }`}
                  >
                    W
                  </button>
                </div>
              )}
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setSelected(null);
                    inputRef.current?.focus();
                  }}
                  title={msg("清空搜索")}
                  aria-label={msg("清空搜索")}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={12} />
                </button>
              )}
            </div>
          </>
        )}

        <div
          ref={listRef}
          role="listbox"
          tabIndex={choices ? 0 : -1}
          className="min-h-0 flex-1 overflow-y-auto p-1.5 outline-none"
        >
          {!choices && isFilesMode && !fileSearchTerm && items.length > 0 && (
            <div className="px-2.5 py-1 text-[11px] text-muted">{msg("最近打开")}</div>
          )}
          {emptyText ? (
            <div className="px-2.5 py-3 text-[12.5px] text-muted">{emptyText}</div>
          ) : (
            items.map((item, index) => {
              const isSelected = index === clampedSelected;
              const showExternalHeader = index === firstExternalIndex && firstExternalIndex >= 0;

              if (item.kind === "workspace") {
                const { entry } = item;
                const dir = entry.path.slice(0, Math.max(0, entry.path.length - entry.name.length - 1));
                return (
                  <button
                    key={`ws:${entry.path}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-index={index}
                    onClick={() => openItem(item)}
                    onMouseMove={() => {
                      if (!isSelected) setSelected(quickOpenKey(item));
                    }}
                    className={`flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                      isSelected ? "bg-active text-ink" : "text-ink hover:bg-hover"
                    }`}
                  >
                    <FileTypeBadge fileName={entry.name} />
                    <span className="shrink-0 font-medium text-ink-strong">{entry.name}</span>
                    {dir && (
                      <span
                        className="min-w-0 truncate font-mono text-[11.5px] text-subtle"
                        title={entry.path}
                      >
                        {dir}
                      </span>
                    )}
                  </button>
                );
              }

              if (item.kind === "external") {
                const { entry } = item;
                const loc = formatExternalEntryLocation(entry);
                return (
                  <div key={`ext:${entry.path}`}>
                    {showExternalHeader && (
                      <div
                        className={`px-2.5 pb-1 text-[11px] font-medium text-subtle ${
                          index === 0 ? "pt-1" : "mt-1 border-t border-line/50 pt-2"
                        }`}
                      >
                        {msg("外部依赖")}
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-index={index}
                      data-external="true"
                      onClick={() => openItem(item)}
                      onMouseMove={() => {
                        if (!isSelected) setSelected(quickOpenKey(item));
                      }}
                      className={`flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                        isSelected ? "bg-active text-ink" : "text-ink hover:bg-hover"
                      }`}
                    >
                      <FileTypeBadge fileName={entry.name} />
                      <span className="shrink-0 font-medium text-ink-strong">{entry.name}</span>
                      {loc && (
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-subtle"
                          title={entry.displayPath}
                        >
                          {loc}
                        </span>
                      )}
                      <span
                        className="ml-auto max-w-[240px] shrink-0 truncate font-mono text-[11px] text-muted"
                        title={entry.origin}
                      >
                        {entry.origin}
                      </span>
                    </button>
                  </div>
                );
              }

              const { match } = item;
              const before = match.lineText.slice(0, match.matchStart);
              const hit = match.lineText.slice(match.matchStart, match.matchEnd);
              const after = match.lineText.slice(match.matchEnd);
              return (
                <button
                  key={`txt:${match.path}:${match.line}:${index}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-index={index}
                  onClick={() => openItem(item)}
                  onMouseMove={() => {
                    if (!isSelected) setSelected(quickOpenKey(item));
                  }}
                  className={`flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                    isSelected ? "bg-active text-ink" : "text-ink hover:bg-hover"
                  }`}
                >
                  <FileTypeBadge fileName={match.name} />
                  <span className="max-w-[180px] shrink-0 truncate font-medium text-ink-strong">
                    {match.name}
                  </span>
                  <span className="w-9 shrink-0 text-right font-mono text-[11.5px] tabular-nums text-subtle">
                    {match.line}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">
                    {before}
                    <span className="rounded-[3px] bg-accent/15 px-0.5 font-semibold text-ink-strong">
                      {hit}
                    </span>
                    {after}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {!choices && (footerPath || footerCount) && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line/70 bg-surface/60 px-3.5 py-1.5 text-[11px] text-muted">
            <span className="min-w-0 truncate font-mono" title={footerPath}>
              {footerPath}
            </span>
            {footerCount && <span className="shrink-0 tabular-nums text-subtle">{footerCount}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
