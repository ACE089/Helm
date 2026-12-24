import { useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { WorkspaceFileEntry } from "../bridge/types";
import { useImeGuard } from "./ime";
import { IconSearch } from "./Icons";
import { FileTypeBadge } from "./FileTypeBadge";
import { msg } from "../locale";

export type PickerProps = {
  cwd: string;
  tabId: string;
  choices?: WorkspaceFileEntry[];
  onChoose?: (entry: WorkspaceFileEntry) => void;
  onClose: () => void;
};

const SEARCH_DEBOUNCE_MS = 160;

export function FilePicker({ cwd, tabId, choices, onChoose, onClose }: PickerProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchSeqRef = useRef(0);
  const imeGuard = useImeGuard();
  const [composing, setComposing] = useState(false);

  const trimmed = query.trim();
  const items = choices ?? results;

  useEffect(() => {
    (inputRef.current ?? listRef.current)?.focus();
  }, []);

  useEffect(() => {
    if (choices) return;
    const seq = ++searchSeqRef.current;
    setResults([]);
    setSelected(0);
    setError(null);
    if (!trimmed) {
      setLoading(false);
      return;
    }
    if (composing) return;
    setLoading(true);
    const timer = setTimeout(() => {
      bridge
        .searchWorkspaceFiles(cwd, trimmed, false)
        .then((entries) => {
          if (searchSeqRef.current !== seq) return;
          setResults(entries.filter((entry) => !entry.isDir));
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (searchSeqRef.current !== seq) return;
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [choices, composing, cwd, trimmed]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected, items]);

  const open = (entry: WorkspaceFileEntry | undefined) => {
    if (!entry) return;
    onClose();
    if (onChoose) onChoose(entry);
    else void useApp.getState().openFileInWorkbench(entry.path, { tabId, knownRelative: true, newTab: true });
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (imeGuard.isImeEvent(event)) return;
    if (["Escape", "ArrowDown", "ArrowUp", "Enter"].includes(event.key)) event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length > 0) setSelected((index) => (index + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length > 0) setSelected((index) => (index - 1 + items.length) % items.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      open(items[selected]);
    }
  };

  const emptyText = choices
    ? null
    : !trimmed
      ? msg("输入文件名或路径")
      : error
        ? msg("搜索失败：{error}", { error })
        : loading
          ? msg("搜索中…")
          : items.length === 0
            ? msg("没有匹配的文件")
            : null;

  return (
    <div
      data-modal-overlay="true"
      className="fixed inset-0 z-[100] flex items-start justify-center bg-black/20 px-4 pt-[14vh]"
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={choices ? msg("选择文件") : msg("快速打开文件")}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
        className="popover-panel flex max-h-[min(420px,70vh)] w-[min(560px,92vw)] flex-col overflow-hidden"
      >
        {choices ? (
          <div className="shrink-0 px-3.5 pb-1.5 pt-3 text-[12px] text-muted">{msg("找到多个匹配的文件，请选择")}</div>
        ) : (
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
              placeholder={msg("按文件名或路径搜索")}
              aria-label={msg("搜索文件")}
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-muted"
            />
          </div>
        )}
        <div
          ref={listRef}
          role="listbox"
          tabIndex={choices ? 0 : -1}
          className="min-h-0 flex-1 overflow-y-auto p-1.5 outline-none"
        >
          {emptyText ? (
            <div className="px-2.5 py-3 text-[12.5px] text-muted">{emptyText}</div>
          ) : (
            items.map((entry, index) => {
              const dir = entry.path.slice(0, Math.max(0, entry.path.length - entry.name.length - 1));
              return (
                <button
                  key={entry.path}
                  type="button"
                  role="option"
                  aria-selected={index === selected}
                  data-index={index}
                  onClick={() => open(entry)}
                  onMouseMove={() => setSelected(index)}
                  className={`flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                    index === selected ? "bg-active text-ink" : "text-ink hover:bg-hover"
                  }`}
                >
                  <FileTypeBadge fileName={entry.name} />
                  <span className="shrink-0 font-medium">{entry.name}</span>
                  {dir && <span className="min-w-0 truncate font-mono text-[11.5px] text-subtle" title={entry.path}>{dir}</span>}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
