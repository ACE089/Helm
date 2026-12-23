import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { bridge } from "../bridge";
import type {
  WorkspaceContentSearchResult,
  WorkspaceSearchFileGroup,
  WorkspaceSearchMatch,
  WorkspaceSearchRepoGroup,
} from "../bridge/types";
import { msg, useUiLanguage } from "../locale";
import { FileTypeBadge } from "./FileTypeBadge";
import { isImeComposing, useImeGuard } from "./ime";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconChevronsDownUp,
  IconChevronsUpDown,
  IconGitBranch,
  IconSearch,
  IconX,
} from "./Icons";

const SEARCH_DEBOUNCE_MS = 180;
const DEFAULT_MAX_RESULTS = 500;

export interface WorkspaceSearchPaneProps {
  tabId: string;
  cwd: string;
  focusSeq?: number;
  onOpenMatch: (
    workspaceRelPath: string,
    line: number,
    opts?: { newTab?: boolean },
  ) => void;
  /** Optional initial state overrides for tests and static rendering. */
  initialQuery?: string;
  initialCaseSensitive?: boolean;
  initialRegex?: boolean;
  initialResult?: WorkspaceContentSearchResult | null;
  initialError?: WorkspaceSearchUiError | null;
  initialLoading?: boolean;
}

export interface WorkspaceSearchUiError {
  code?: string;
  message: string;
}

export interface MatchPreviewParts {
  before: string;
  match: string;
  after: string;
}

export interface VisibleSearchMatch {
  key: string;
  repoRelPath: string;
  filePath: string;
  line: number;
  column: number;
  match: WorkspaceSearchMatch;
}

/** Slices `lineText` safely using UTF-16 code unit offsets returned by the backend. */
export function splitMatchPreview(
  lineText: string,
  matchStart: number,
  matchEnd: number,
): MatchPreviewParts {
  const len = lineText.length;
  const start = Math.max(0, Math.min(len, Number.isFinite(matchStart) ? Math.trunc(matchStart) : 0));
  const end = Math.max(start, Math.min(len, Number.isFinite(matchEnd) ? Math.trunc(matchEnd) : start));
  return {
    before: lineText.slice(0, start),
    match: lineText.slice(start, end),
    after: lineText.slice(end),
  };
}

export function isMultiRepoSearchResult(result: WorkspaceContentSearchResult): boolean {
  return result.groups.length > 1 || result.groups.some((group) => group.repoRelPath !== ".");
}

export function splitFilePath(relPath: string): { fileName: string; dirPath: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx < 0) return { fileName: relPath, dirPath: "" };
  return {
    fileName: relPath.slice(idx + 1),
    dirPath: relPath.slice(0, idx),
  };
}

export function buildMatchKey(
  repoRelPath: string,
  filePath: string,
  line: number,
  column: number,
  idx: number,
): string {
  return `${repoRelPath}\0${filePath}\0${line}\0${column}\0${idx}`;
}

export function flattenVisibleMatches(
  result: WorkspaceContentSearchResult | null,
  collapsedRepos: ReadonlySet<string>,
  collapsedFiles: ReadonlySet<string>,
): VisibleSearchMatch[] {
  if (!result || result.groups.length === 0) return [];
  const multiRepo = isMultiRepoSearchResult(result);
  const out: VisibleSearchMatch[] = [];
  for (const group of result.groups) {
    if (multiRepo && collapsedRepos.has(group.repoRelPath)) continue;
    for (const file of group.files) {
      const fileKey = `${group.repoRelPath}\0${file.path}`;
      if (collapsedFiles.has(fileKey)) continue;
      for (let i = 0; i < file.matches.length; i += 1) {
        const match = file.matches[i];
        out.push({
          key: buildMatchKey(group.repoRelPath, file.path, match.line, match.column, i),
          repoRelPath: group.repoRelPath,
          filePath: file.path,
          line: match.line,
          column: match.column,
          match,
        });
      }
    }
  }
  return out;
}

export function stepVisibleMatchIndex(current: number, count: number, delta: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return delta === 1 ? 0 : count - 1;
  return (current + delta + count) % count;
}

export function isStaleSearchSeq(requestSeq: number, latestSeq: number): boolean {
  return requestSeq !== latestSeq;
}

export function isWorkspaceSearchModClick(event: {
  metaKey?: boolean;
  ctrlKey?: boolean;
}): boolean {
  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  return isMac ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
}

export function searchErrorMessage(err: unknown): WorkspaceSearchUiError {
  if (err && typeof err === "object") {
    const obj = err as { code?: unknown; message?: unknown };
    const code = typeof obj.code === "string" ? obj.code : undefined;
    const message = typeof obj.message === "string" && obj.message.trim()
      ? obj.message
      : String(err);
    return { code, message };
  }
  return { message: err instanceof Error ? err.message : String(err) };
}

/** Returns false when Enter targets a non-match button (toolbar toggles, headers, retry). */
export function isNonMatchButtonTarget(
  target: { tagName?: string; hasAttribute?: (name: string) => boolean } | null,
): boolean {
  if (!target || typeof target.tagName !== "string") return false;
  return (
    target.tagName.toUpperCase() === "BUTTON" &&
    !target.hasAttribute?.("data-search-match")
  );
}

function MatchLineRow({
  match,
  selected,
  filePath,
  onSelect,
  onOpenMatch,
  rowRef,
}: {
  match: WorkspaceSearchMatch;
  selected: boolean;
  filePath: string;
  onSelect: () => void;
  onOpenMatch: (path: string, line: number, opts?: { newTab?: boolean }) => void;
  rowRef: (el: HTMLButtonElement | null) => void;
}) {
  const parts = splitMatchPreview(match.lineText, match.matchStart, match.matchEnd);
  return (
    <button
      ref={rowRef}
      type="button"
      data-search-match=""
      aria-selected={selected}
      title={`${filePath}:${match.line}`}
      onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
        onSelect();
        onOpenMatch(filePath, match.line, { newTab: isWorkspaceSearchModClick(event) });
      }}
      className={`flex w-full items-baseline gap-2 px-3 py-1 text-left font-mono text-ui-xs leading-[18px] transition-colors ${
        selected
          ? "bg-active text-ink-strong"
          : "text-ink hover:bg-hover"
      }`}
    >
      <span className="w-9 shrink-0 select-none text-right tabular-nums text-subtle">
        {match.line}
      </span>
      <span className="min-w-0 flex-1 truncate whitespace-pre">
        {parts.before}
        {parts.match && (
          <mark className="rounded-[2px] bg-warn/25 text-ink-strong">
            {parts.match}
          </mark>
        )}
        {parts.after}
      </span>
    </button>
  );
}

function FileResultGroup({
  group,
  file,
  indented,
  collapsed,
  selectedKey,
  onToggleFile,
  onSelectKey,
  onOpenMatch,
  matchRefs,
}: {
  group: WorkspaceSearchRepoGroup;
  file: WorkspaceSearchFileGroup;
  indented: boolean;
  collapsed: boolean;
  selectedKey: string | null;
  onToggleFile: (fileKey: string) => void;
  onSelectKey: (key: string) => void;
  onOpenMatch: (path: string, line: number, opts?: { newTab?: boolean }) => void;
  matchRefs: { current: Map<string, HTMLButtonElement> };
}) {
  const fileKey = `${group.repoRelPath}\0${file.path}`;
  const { fileName, dirPath } = splitFilePath(file.repoPath);
  return (
    <div data-search-file={file.path}>
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => onToggleFile(fileKey)}
        className={`flex w-full items-center gap-1.5 py-1 pr-2.5 text-left text-ui-sm text-ink transition-colors hover:bg-hover ${
          indented ? "pl-5" : "pl-2"
        }`}
      >
        {collapsed ? (
          <IconChevronRight size={12} className="text-muted" />
        ) : (
          <IconChevronDown size={12} className="text-muted" />
        )}
        <FileTypeBadge fileName={fileName} />
        <span className="shrink-0 font-medium text-ink-strong">{fileName}</span>
        {dirPath && (
          <span className="min-w-0 flex-1 truncate text-ui-xs text-subtle" title={dirPath}>
            {dirPath}
          </span>
        )}
        {!dirPath && <span className="flex-1" />}
        <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[10px] tabular-nums text-muted">
          {file.matchCount}
        </span>
      </button>
      {!collapsed && (
        <div className="pb-1">
          {file.matches.map((match, idx) => {
            const key = buildMatchKey(group.repoRelPath, file.path, match.line, match.column, idx);
            return (
              <MatchLineRow
                key={key}
                match={match}
                selected={selectedKey === key}
                filePath={file.path}
                onSelect={() => onSelectKey(key)}
                onOpenMatch={onOpenMatch}
                rowRef={(el) => {
                  if (el) matchRefs.current.set(key, el);
                  else matchRefs.current.delete(key);
                }}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export function WorkspaceSearchPane({
  tabId,
  cwd,
  focusSeq = 0,
  onOpenMatch,
  initialQuery = "",
  initialCaseSensitive = false,
  initialRegex = false,
  initialResult = null,
  initialError = null,
  initialLoading = false,
}: WorkspaceSearchPaneProps) {
  useUiLanguage();
  const { onCompositionStart, onCompositionEnd, isImeEvent } = useImeGuard();
  const [composing, setComposing] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [caseSensitive, setCaseSensitive] = useState(initialCaseSensitive);
  const [regex, setRegex] = useState(initialRegex);
  const [result, setResult] = useState<WorkspaceContentSearchResult | null>(initialResult);
  const [error, setError] = useState<WorkspaceSearchUiError | null>(initialError);
  const [loading, setLoading] = useState(initialLoading);
  const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => new Set());
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const [selectedIndex, setSelectedIndex] = useState(-1);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const matchRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const requestSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevFocusSeqRef = useRef(focusSeq);
  const skipInitialEffectRef = useRef(
    initialResult !== null || initialError !== null || initialLoading,
  );
  const prevScopeRef = useRef(`${tabId}\0${cwd}`);

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const executeSearch = useCallback(
    async (
      targetCwd: string,
      nextQuery: string,
      nextCaseSensitive: boolean,
      nextRegex: boolean,
    ) => {
      clearDebounce();
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      if (!nextQuery.trim() || !targetCwd) {
        setLoading(false);
        setError(null);
        setResult(null);
        setSelectedIndex(-1);
        return;
      }

      if (!bridge?.searchWorkspaceContent) {
        setLoading(false);
        setResult(null);
        setError({ message: msg("当前环境不支持工作区全文搜索") });
        setSelectedIndex(-1);
        return;
      }

      setLoading(true);
      setError(null);
      try {
        const res = await bridge.searchWorkspaceContent({
          cwd: targetCwd,
          query: nextQuery,
          caseSensitive: nextCaseSensitive,
          regex: nextRegex,
          maxResults: DEFAULT_MAX_RESULTS,
        });
        if (isStaleSearchSeq(seq, requestSeqRef.current)) return;
        setResult(res);
        setCollapsedRepos(new Set());
        setCollapsedFiles(new Set());
        setSelectedIndex(-1);
        setLoading(false);
      } catch (err) {
        if (isStaleSearchSeq(seq, requestSeqRef.current)) return;
        setResult(null);
        setError(searchErrorMessage(err));
        setSelectedIndex(-1);
        setLoading(false);
      }
    },
    [clearDebounce],
  );

  // Focus & select query on mount and whenever focusSeq increments (⌘⇧F re-focus).
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (focusSeq !== prevFocusSeqRef.current) {
      prevFocusSeqRef.current = focusSeq;
      input.select();
    }
  }, [focusSeq]);

  // Execute immediately when switching workspace cwd/tab, otherwise debounce query/toggle edits.
  useEffect(() => {
    const scope = `${tabId}\0${cwd}`;
    const scopeChanged = scope !== prevScopeRef.current;
    prevScopeRef.current = scope;
    if (scopeChanged) {
      clearDebounce();
      setCollapsedRepos(new Set());
      setCollapsedFiles(new Set());
      setSelectedIndex(-1);
    }
    if (skipInitialEffectRef.current) {
      skipInitialEffectRef.current = false;
      return;
    }
    clearDebounce();
    if (composing) {
      return;
    }
    if (!query.trim()) {
      requestSeqRef.current += 1;
      setLoading(false);
      setError(null);
      setResult(null);
      setSelectedIndex(-1);
      return;
    }
    if (scopeChanged) {
      void executeSearch(cwd, query, caseSensitive, regex);
      return;
    }
    debounceTimerRef.current = setTimeout(() => {
      void executeSearch(cwd, query, caseSensitive, regex);
    }, SEARCH_DEBOUNCE_MS);
    return clearDebounce;
  }, [tabId, cwd, query, caseSensitive, regex, composing, clearDebounce, executeSearch]);

  useEffect(() => () => {
    clearDebounce();
    requestSeqRef.current += 1;
  }, [clearDebounce]);

  const multiRepo = useMemo(
    () => (result ? isMultiRepoSearchResult(result) : false),
    [result],
  );
  const visibleMatches = useMemo(
    () => flattenVisibleMatches(result, collapsedRepos, collapsedFiles),
    [result, collapsedRepos, collapsedFiles],
  );
  const selectedKey =
    selectedIndex >= 0 && selectedIndex < visibleMatches.length
      ? visibleMatches[selectedIndex].key
      : null;

  useEffect(() => {
    if (!selectedKey) return;
    matchRefs.current.get(selectedKey)?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  const allCollapsed = useMemo(() => {
    if (!result || result.totalFiles === 0) return false;
    if (multiRepo) {
      return result.groups.every((group) => collapsedRepos.has(group.repoRelPath));
    }
    return result.groups.every((group) =>
      group.files.every((file) => collapsedFiles.has(`${group.repoRelPath}\0${file.path}`)),
    );
  }, [result, multiRepo, collapsedRepos, collapsedFiles]);

  const handleToggleCollapseAll = useCallback(() => {
    if (!result) return;
    if (allCollapsed) {
      setCollapsedRepos(new Set());
      setCollapsedFiles(new Set());
      return;
    }
    if (multiRepo) {
      setCollapsedRepos(new Set(result.groups.map((group) => group.repoRelPath)));
    } else {
      const nextFiles = new Set<string>();
      for (const group of result.groups) {
        for (const file of group.files) {
          nextFiles.add(`${group.repoRelPath}\0${file.path}`);
        }
      }
      setCollapsedFiles(nextFiles);
    }
    setSelectedIndex(-1);
  }, [result, multiRepo, allCollapsed]);

  const handleToggleRepo = useCallback((repoRelPath: string) => {
    setCollapsedRepos((prev) => {
      const next = new Set(prev);
      if (next.has(repoRelPath)) next.delete(repoRelPath);
      else next.add(repoRelPath);
      return next;
    });
    setSelectedIndex(-1);
  }, []);

  const handleToggleFile = useCallback((fileKey: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
    setSelectedIndex(-1);
  }, []);

  const handleSelectKey = useCallback(
    (key: string) => {
      const idx = visibleMatches.findIndex((item) => item.key === key);
      setSelectedIndex(idx);
    },
    [visibleMatches],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (isImeComposing(event) || isImeEvent(event)) return;
      if (event.key === "ArrowDown") {
        if (visibleMatches.length === 0) return;
        event.preventDefault();
        setSelectedIndex((prev) => stepVisibleMatchIndex(prev, visibleMatches.length, 1));
        return;
      }
      if (event.key === "ArrowUp") {
        if (visibleMatches.length === 0) return;
        event.preventDefault();
        setSelectedIndex((prev) => stepVisibleMatchIndex(prev, visibleMatches.length, -1));
        return;
      }
      if (event.key === "Enter") {
        if (
          isNonMatchButtonTarget(
            event.target as { tagName?: string; hasAttribute?: (name: string) => boolean } | null,
          )
        ) {
          return;
        }
        if (selectedIndex >= 0 && selectedIndex < visibleMatches.length) {
          event.preventDefault();
          const item = visibleMatches[selectedIndex];
          onOpenMatch(item.filePath, item.line, { newTab: isWorkspaceSearchModClick(event) });
          return;
        }
        if (event.target === inputRef.current && query.trim()) {
          event.preventDefault();
          void executeSearch(cwd, query, caseSensitive, regex);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (event.target === inputRef.current && query.length > 0) {
          setQuery("");
        } else {
          inputRef.current?.blur();
          setSelectedIndex(-1);
        }
      }
    },
    [isImeEvent, visibleMatches, selectedIndex, onOpenMatch, query, cwd, caseSensitive, regex, executeSearch],
  );

  const trimmedQuery = query.trim();
  const hasResults = Boolean(result && result.totalMatches > 0);
  const toggleBtnBase =
    "flex h-5 min-w-5 shrink-0 items-center justify-center rounded px-1 text-[11px] font-medium transition-colors";

  return (
    <div
      data-search-pane={tabId}
      className="flex h-full min-h-0 flex-col bg-surface"
      onKeyDown={handleKeyDown}
    >
      <div className="shrink-0 border-b border-line px-2.5 py-2">
        <div className="flex h-8 items-center gap-1 rounded-md border border-line bg-surface-2 px-2 focus-within:border-accent/60">
          <IconSearch size={13} className="text-muted" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(-1);
            }}
            onCompositionStart={() => {
              onCompositionStart();
              setComposing(true);
            }}
            onCompositionEnd={() => {
              onCompositionEnd();
              setComposing(false);
            }}
            placeholder={msg("在工作区中搜索文本…")}
            aria-label={msg("工作区全文搜索")}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            className="min-w-0 flex-1 bg-transparent text-ui-sm text-ink-strong placeholder:text-subtle focus:outline-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label={msg("清空搜索")}
              title={msg("清空搜索")}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconX size={12} />
            </button>
          )}
          <button
            type="button"
            aria-pressed={caseSensitive}
            aria-label={msg("区分大小写")}
            title={msg("区分大小写")}
            onClick={() => setCaseSensitive((prev) => !prev)}
            className={`${toggleBtnBase} ${
              caseSensitive
                ? "bg-active text-ink-strong"
                : "text-muted hover:bg-hover hover:text-ink"
            }`}
          >
            Aa
          </button>
          <button
            type="button"
            aria-pressed={regex}
            aria-label={msg("使用正则表达式")}
            title={msg("使用正则表达式")}
            onClick={() => setRegex((prev) => !prev)}
            className={`${toggleBtnBase} font-mono ${
              regex
                ? "bg-active text-ink-strong"
                : "text-muted hover:bg-hover hover:text-ink"
            }`}
          >
            .*
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-2 flex items-start gap-1.5 rounded-md bg-danger-soft px-2 py-1.5 text-ui-xs text-danger"
          >
            <IconAlertCircle size={13} className="mt-0.5" />
            <span className="min-w-0 flex-1 break-words">
              {error.code === "invalid_regex"
                ? error.message
                : msg("搜索失败：{error}", { error: error.message })}
            </span>
            {error.code !== "invalid_regex" && (
              <button
                type="button"
                onClick={() => void executeSearch(cwd, query, caseSensitive, regex)}
                className="shrink-0 rounded px-1.5 py-0.5 font-medium text-danger transition-colors hover:bg-danger/10"
              >
                {msg("重试")}
              </button>
            )}
          </div>
        )}

        {trimmedQuery && result && !error && (
          <div className="mt-1.5 flex items-center justify-between gap-2 text-ui-xs text-muted">
            <span className="tabular-nums">
              {msg("{files} 个文件中有 {matches} 处匹配", {
                files: String(result.totalFiles),
                matches: String(result.totalMatches),
              })}
            </span>
            {hasResults && (
              <button
                type="button"
                onClick={handleToggleCollapseAll}
                aria-label={allCollapsed ? msg("全部展开") : msg("全部折叠")}
                title={allCollapsed ? msg("全部展开") : msg("全部折叠")}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {allCollapsed ? (
                  <IconChevronsUpDown size={13} />
                ) : (
                  <IconChevronsDownUp size={13} />
                )}
              </button>
            )}
          </div>
        )}

        {result?.truncated && !error && (
          <div
            data-search-truncated=""
            className="mt-1.5 rounded-md bg-warn-soft px-2 py-1 text-ui-xs text-warn"
          >
            {msg("结果过多，仅展示前 {count} 条匹配", {
              count: String(result.totalMatches),
            })}
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {loading && (
          <div className="flex items-center gap-2 px-3 py-4 text-ui-sm text-muted">
            <span className="spinner !h-3 !w-3" aria-hidden="true" />
            <span>{msg("正在搜索内容…")}</span>
          </div>
        )}

        {!loading && !trimmedQuery && !error && (
          <div className="px-3 py-6 text-center text-ui-sm text-subtle">
            {msg("输入关键词在工作区代码中搜索")}
          </div>
        )}

        {!loading && trimmedQuery && !error && result && result.totalMatches === 0 && (
          <div className="px-3 py-6 text-center text-ui-sm text-subtle">
            {msg("未找到匹配内容")}
          </div>
        )}

        {!loading && !error && hasResults && result && (
          <div role="list" aria-label={msg("工作区全文搜索")}>
            {result.groups.map((group) => {
              const repoCollapsed = multiRepo && collapsedRepos.has(group.repoRelPath);
              if (!multiRepo) {
                return (
                  <div key={group.repoRelPath} data-search-repo={group.repoRelPath}>
                    {group.files.map((file) => {
                      const fileKey = `${group.repoRelPath}\0${file.path}`;
                      return (
                        <FileResultGroup
                          key={fileKey}
                          group={group}
                          file={file}
                          indented={false}
                          collapsed={collapsedFiles.has(fileKey)}
                          selectedKey={selectedKey}
                          onToggleFile={handleToggleFile}
                          onSelectKey={handleSelectKey}
                          onOpenMatch={onOpenMatch}
                          matchRefs={matchRefs}
                        />
                      );
                    })}
                  </div>
                );
              }
              return (
                <div key={group.repoRelPath} data-search-repo={group.repoRelPath} className="mb-1">
                  <button
                    type="button"
                    data-search-repo-header=""
                    aria-expanded={!repoCollapsed}
                    onClick={() => handleToggleRepo(group.repoRelPath)}
                    className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink-strong"
                  >
                    {repoCollapsed ? (
                      <IconChevronRight size={12} className="text-muted" />
                    ) : (
                      <IconChevronDown size={12} className="text-muted" />
                    )}
                    <IconGitBranch size={12} className="text-muted" />
                    <span className="min-w-0 flex-1 truncate">{group.repoName}</span>
                    <span className="shrink-0 tabular-nums text-[10px] text-subtle">
                      {group.matchCount}
                    </span>
                  </button>
                  {!repoCollapsed &&
                    group.files.map((file) => {
                      const fileKey = `${group.repoRelPath}\0${file.path}`;
                      return (
                        <FileResultGroup
                          key={fileKey}
                          group={group}
                          file={file}
                          indented
                          collapsed={collapsedFiles.has(fileKey)}
                          selectedKey={selectedKey}
                          onToggleFile={handleToggleFile}
                          onSelectKey={handleSelectKey}
                          onOpenMatch={onOpenMatch}
                          matchRefs={matchRefs}
                        />
                      );
                    })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
