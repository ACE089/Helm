import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceSymbolMatch } from "../bridge/types";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconSearch, IconX } from "./Icons";
import { isTestFilePath } from "./ReviewVisuals";
import { useImeGuard } from "./ime";
import { msg } from "../locale";

function stripExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}

export function filterSymbolMatches(
  matches: readonly WorkspaceSymbolMatch[],
  query: string,
): WorkspaceSymbolMatch[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return matches as WorkspaceSymbolMatch[];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return matches.filter((match) => {
    const haystack = `${match.name} ${match.path} ${match.ownerType ?? ""} ${match.lineText} :${match.line}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

export interface SymbolMatchesPickerProps {
  symbol: string;
  constant?: boolean;
  ownerType?: string;
  mode: "usages" | "declarations";
  matches: WorkspaceSymbolMatch[];
  onChoose: (match: WorkspaceSymbolMatch) => void;
  onClose: () => void;
}

const FILTER_BAR_THRESHOLD = 4;

export function SymbolMatchesPicker({
  symbol,
  constant,
  ownerType,
  mode,
  matches,
  onChoose,
  onClose,
}: SymbolMatchesPickerProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const imeGuard = useImeGuard();
  const showFilter = matches.length >= FILTER_BAR_THRESHOLD;

  const filteredMatches = useMemo(
    () => (showFilter && query ? filterSymbolMatches(matches, query) : matches),
    [matches, query, showFilter],
  );

  const clampedSelected =
    filteredMatches.length === 0 ? 0 : Math.min(selected, filteredMatches.length - 1);
  const activeMatch = filteredMatches[clampedSelected];

  useEffect(() => {
    if (showFilter && filterInputRef.current) {
      filterInputRef.current.focus();
    } else {
      listRef.current?.focus();
    }
  }, [showFilter]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${clampedSelected}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [clampedSelected, filteredMatches]);

  const choose = (match: WorkspaceSymbolMatch | undefined) => {
    if (!match) return;
    onClose();
    onChoose(match);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (imeGuard.isImeEvent(event)) return;
    if (["Escape", "ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", "Enter"].includes(event.key)) {
      event.stopPropagation();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (query) {
        setQuery("");
        setSelected(0);
      } else {
        onClose();
      }
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredMatches.length > 0) setSelected((index) => (index + 1) % filteredMatches.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredMatches.length > 0) {
        setSelected((index) => (index - 1 + filteredMatches.length) % filteredMatches.length);
      }
    } else if (event.key === "PageDown") {
      event.preventDefault();
      if (filteredMatches.length > 0) {
        setSelected((index) => Math.min(filteredMatches.length - 1, index + 8));
      }
    } else if (event.key === "PageUp") {
      event.preventDefault();
      if (filteredMatches.length > 0) {
        setSelected((index) => Math.max(0, index - 8));
      }
    } else if (event.key === "Home" && document.activeElement !== filterInputRef.current) {
      event.preventDefault();
      setSelected(0);
    } else if (event.key === "End" && document.activeElement !== filterInputRef.current) {
      event.preventDefault();
      if (filteredMatches.length > 0) setSelected(filteredMatches.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(filteredMatches[clampedSelected]);
    }
  };

  const countLabel =
    mode === "usages"
      ? msg("{count} 个用法", { count: matches.length })
      : msg("{count} 个定义", { count: matches.length });

  return (
    <div
      data-modal-overlay="true"
      className="fixed inset-0 z-[100] flex items-start justify-center bg-black/20 px-4 pt-[14vh]"
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "declarations" ? msg("选择 {symbol} 的定义", { symbol })
          : constant ? msg("常量 {symbol} 的用法", { symbol }) : msg("方法 {symbol} 的用法", { symbol })}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
        className="popover-panel flex max-h-[min(460px,72vh)] w-[min(720px,94vw)] flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-1.5 text-ui-sm">
            <span className="shrink-0 text-muted">{constant ? msg("常量") : msg("方法")}</span>
            <span className="truncate font-mono font-medium text-ink-strong">{symbol}</span>
            {ownerType && (
              <span className="min-w-0 truncate font-mono text-ui-xs text-subtle">
                {ownerType}
              </span>
            )}
            <span className="shrink-0 text-ui-xs tabular-nums text-muted">
              · {query ? `${filteredMatches.length}/${matches.length}` : countLabel}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            title={msg("关闭 (Esc)")}
            aria-label={msg("关闭")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={13} />
          </button>
        </div>

        {showFilter && (
          <div className="flex shrink-0 items-center gap-2 border-b border-line/70 px-3.5 py-1.5">
            <IconSearch size={13} className="shrink-0 text-subtle" />
            <input
              ref={filterInputRef}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelected(0);
              }}
              onCompositionStart={imeGuard.onCompositionStart}
              onCompositionEnd={imeGuard.onCompositionEnd}
              placeholder={msg("过滤文件、类型或代码片段…")}
              aria-label={msg("过滤符号匹配结果")}
              spellCheck={false}
              autoComplete="off"
              className="h-6 min-w-0 flex-1 bg-transparent text-ui-sm text-ink outline-none placeholder:text-subtle"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setSelected(0);
                  filterInputRef.current?.focus();
                }}
                title={msg("清空过滤")}
                aria-label={msg("清空过滤")}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconX size={11.5} />
              </button>
            )}
          </div>
        )}

        <div
          ref={listRef}
          role="listbox"
          tabIndex={0}
          className="min-h-0 flex-1 overflow-y-auto p-1.5 outline-none"
        >
          {filteredMatches.length === 0 ? (
            <div className="px-3 py-6 text-center text-ui-sm text-muted">
              {msg("无匹配结果")}
            </div>
          ) : (
            filteredMatches.map((match, index) => {
              const isSelected = index === clampedSelected;
              const isTestFile = isTestFilePath(match.path);
              const showOwnerType = Boolean(match.ownerType && match.ownerType !== stripExt(match.name));
              const isPossible = match.confidence === "possible";
              const before = match.lineText.slice(0, match.matchStart);
              const hit = match.lineText.slice(match.matchStart, match.matchEnd);
              const after = match.lineText.slice(match.matchEnd);

              return (
                <button
                  key={`${match.path}:${match.line}:${match.matchStart}:${index}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-index={index}
                  data-test-file={isTestFile ? "true" : undefined}
                  data-active={isSelected ? "true" : undefined}
                  data-confidence={match.confidence}
                  onClick={() => choose(match)}
                  onMouseMove={() => {
                    if (selected !== index) setSelected(index);
                  }}
                  className={`flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-ui-sm transition-colors ${
                    isTestFile
                      ? "review-row-test text-ink"
                      : isSelected
                        ? "bg-active text-ink"
                        : "text-ink hover:bg-hover"
                  }${isPossible ? " opacity-75" : ""}`}
                >
                  <FileTypeBadge fileName={match.path} />
                  <span className="max-w-[200px] shrink-0 truncate font-medium text-ink-strong">
                    {match.name}
                  </span>
                  {showOwnerType && (
                    <span className="max-w-[160px] shrink-0 truncate font-mono text-ui-xs text-subtle">
                      {match.ownerType}
                    </span>
                  )}
                  <span className="w-9 shrink-0 text-right font-mono text-code-sm tabular-nums text-subtle">
                    {match.line}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-code-sm text-muted">
                    {before}
                    <span className="font-semibold text-ink-strong">{hit}</span>
                    {after}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {activeMatch && (
          <div className="shrink-0 truncate border-t border-line bg-surface/60 px-3.5 py-1.5 font-mono text-ui-xs text-muted">
            {activeMatch.path}
          </div>
        )}
      </div>
    </div>
  );
}
