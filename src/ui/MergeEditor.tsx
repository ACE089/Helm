import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge, type MergeConflict, type MergeResolution, type RepoSummary } from "../bridge";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import {
  choiceText,
  computeContextFold,
  conflicts,
  editsFor,
  findCommonContextEdges,
  MERGE_CONTEXT_EXPAND_STEP,
  mergeError,
  mergeText,
  parseMerge,
  spliceRawLines,
  splitRawLines,
  stripLineEnding,
  type ContextExpand,
  type ContextSliceRange,
  type Edit,
  type Part,
} from "../git/merge";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  IconAlertTriangle,
  IconArrowDown,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronsUpDown,
  IconChevronUp,
  IconCopy,
  IconEdit,
  IconGitBranch,
  IconRefresh,
  IconSparkles,
  IconUndo,
  IconX,
} from "./Icons";
import { KbdChip } from "./ReviewVisuals";
import { highlightCodeLines, highlightContainerClass } from "./syntax-highlight";

export interface MergeConflictSource {
  read: (path: string) => Promise<MergeConflict | null>;
  resolve: (path: string, version: string, result: MergeResolution) => Promise<void>;
  pendingPaths?: string[];
  backLabel?: string;
  resolvedToast?: string;
  hideAskAi?: boolean;
}

interface Props {
  cwd: string;
  repo: RepoSummary;
  path: string;
  open: (path: string) => void;
  close: () => void;
  ask: (paths: string[]) => void;
  refresh: () => Promise<void>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  conflictSource?: MergeConflictSource;
}

function splitPath(fullPath: string): { name: string; dir: string } {
  const slash = fullPath.lastIndexOf("/");
  if (slash < 0) return { name: fullPath, dir: "" };
  return {
    name: fullPath.slice(slash + 1),
    dir: fullPath.slice(0, slash),
  };
}

// Drafts survive workbench unmounts. Never silently apply a draft to a different version.
interface Draft {
  version: string;
  edits: Edit[];
}
const drafts = new Map<string, Draft>();
const draftKey = (repo: string, path: string) => repo + "\0" + path;

// Only offer a copy after an external resolution. Never write over its result.
export function RecoveredMergeDrafts({ repos }: { repos: RepoSummary[] }) {
  useUiLanguage();
  const [, redraw] = useState(0);
  if (!drafts.size) return null;
  const recovered = [];
  for (const [key, draft] of drafts) {
    const [root, path] = key.split("\0");
    const repo = repos.find((r) => r.absPath === root);
    if (!repo || repo.error || conflicts(repo).some((f) => f.path === path)) continue;
    const text = draft.edits.map((e) => e.text).join("");
    recovered.push(
      <details key={key} className="merge-ui merge-recovered">
        <summary>
          <IconAlertTriangle size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1 truncate">
            {msg("{repo} / {path} 已在外部处理，查看保留的手动草稿", { repo: repo.name, path })}
          </span>
        </summary>
        <pre>{text}</pre>
        <div className="merge-row justify-end">
          <button
            type="button"
            className="merge-ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(text);
              useApp.getState().showToast(msg("已复制保留的草稿内容"), "info");
            }}
          >
            <IconCopy size={12} />
            {msg("复制草稿")}
          </button>
          <button
            type="button"
            className="merge-secondary"
            onClick={() => {
              drafts.delete(key);
              redraw((n) => n + 1);
            }}
          >
            {msg("移除草稿")}
          </button>
        </div>
      </details>,
    );
  }
  return <>{recovered}</>;
}

function FilePickerPopover({
  paths,
  pendingPaths,
  currentPath,
  disabled,
  onSelect,
}: {
  paths: string[];
  pendingPaths: Set<string>;
  currentPath: string;
  disabled: boolean;
  onSelect: (path: string) => void;
}) {
  useUiLanguage();
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  const { name, dir } = splitPath(currentPath);

  return (
    <div ref={wrapRef} className="merge-picker">
      <button
        type="button"
        className="merge-picker-trigger"
        aria-label={msg("切换冲突文件")}
        aria-haspopup="listbox"
        aria-expanded={menuOpen}
        disabled={disabled}
        onClick={() => setMenuOpen((v) => !v)}
      >
        <FileTypeBadge fileName={currentPath} />
        {dir && <span className="merge-picker-dir">{dir}/</span>}
        <span className="merge-picker-name">{name}</span>
        <IconChevronDown
          size={13}
          className={`shrink-0 text-muted transition-transform duration-150 ${menuOpen ? "rotate-180" : ""}`}
        />
      </button>

      {menuOpen && (
        <div role="listbox" aria-label={msg("冲突文件列表")} className="merge-picker-menu">
          {paths.map((p) => {
            const done = !pendingPaths.has(p);
            const active = p === currentPath;
            const item = splitPath(p);
            return (
              <button
                key={p}
                type="button"
                role="option"
                aria-selected={active}
                data-active={active || undefined}
                data-done={done || undefined}
                disabled={disabled || done}
                className="merge-picker-item"
                title={p}
                onClick={() => {
                  setMenuOpen(false);
                  if (!done) onSelect(p);
                }}
              >
                {done ? (
                  <IconCheck size={13} className="shrink-0 text-ok" />
                ) : (
                  <span className="merge-dot warn" aria-hidden="true" />
                )}
                <FileTypeBadge fileName={p} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-ink-strong">{item.name}</span>
                  {item.dir && <span className="block truncate text-[11px] text-subtle">{item.dir}</span>}
                </span>
                {active && <IconCheck size={13} className="shrink-0 text-muted" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MergeEditor(props: Props) {
  useUiLanguage();
  const { repo, path, open, close, busy, ask, conflictSource } = props;
  const pending = useMemo(
    () =>
      conflictSource?.pendingPaths
        ? conflictSource.pendingPaths.map((p) => ({ path: p, worktreeHash: undefined as string | undefined }))
        : conflicts(repo),
    [conflictSource?.pendingPaths, repo],
  );
  const [initial] = useState(() => pending.map((f) => f.path));
  const paths = [...new Set([...initial, ...pending.map((f) => f.path)])];
  const pendingSet = useMemo(() => new Set(pending.map((f) => f.path)), [pending]);
  const current = pending.find((f) => f.path === path);
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<{ path: string; data?: MergeConflict; error?: string }>();
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    if (!current) return;
    const loader = conflictSource
      ? conflictSource.read(path)
      : bridge.gitMerge(props.cwd, repo.relPath, { kind: "read", path });
    loader
      .then((data) => {
        if (active && data) {
          setLoaded((previous) =>
            previous?.path === path && previous.data?.version === data.version
              ? previous
              : { path, data },
          );
        }
      })
      .catch((e) => {
        if (active) setLoaded({ path, error: mergeError(e) });
      });
    return () => {
      active = false;
    };
  }, [props.cwd, repo.relPath, path, current?.worktreeHash, !!current, repo.indexStamp, reload, conflictSource]);

  const selected = loaded?.path === path ? loaded : null;
  const resolvedCount = paths.length - pending.length;
  const progressPct = paths.length > 0 ? Math.round((resolvedCount / paths.length) * 100) : 100;

  return (
    <div className="merge-shell">
      <header className="merge-header" data-tauri-drag-region>
        <button type="button" className="merge-ghost" disabled={busy} onClick={close}>
          <IconArrowLeft size={14} />
          {conflictSource?.backLabel ?? msg("返回改动")}
        </button>

        <span className="merge-divider-v" aria-hidden="true" />

        <span className="merge-crumb-repo">{repo.name}</span>
        <span className="merge-crumb-sep" aria-hidden="true">
          /
        </span>

        <FilePickerPopover
          paths={paths}
          pendingPaths={pendingSet}
          currentPath={path}
          disabled={busy}
          onSelect={open}
        />

        <span className="flex-1" data-tauri-drag-region />

        {/* Document injects Undo/Redo & Conflict Stepper cleanly here */}
        <div ref={setHeaderSlot} className="merge-row" />

        <button
          type="button"
          className="merge-icon-btn"
          title={msg("重新读取文件")}
          aria-label={msg("重新读取文件")}
          disabled={busy}
          onClick={() => {
            setReload((x) => x + 1);
            void props.refresh();
          }}
        >
          <IconRefresh size={14} />
        </button>

        {current && !conflictSource?.hideAskAi && (
          <>
            <span className="merge-divider-v" aria-hidden="true" />
            <button
              type="button"
              className="merge-secondary"
              disabled={busy}
              onClick={() => ask([path])}
            >
              <IconSparkles size={13} />
              {msg("AI 解决此文件")}
            </button>
          </>
        )}
      </header>

      <div className="merge-body">
        <aside className="merge-aside">
          <div className="merge-aside-head">
            <div className="merge-aside-title-row">
              <span className="merge-aside-title">{msg("冲突文件")}</span>
              <span className="merge-aside-progress-text">
                {msg("{resolved} / {total} 已解决", { resolved: resolvedCount, total: paths.length })}
              </span>
            </div>
            <div className="merge-progress-track" aria-hidden="true">
              <div className="merge-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>

          <div className="merge-aside-list">
            {paths.map((p) => {
              const done = !pendingSet.has(p);
              const { name, dir } = splitPath(p);
              return (
                <button
                  key={p}
                  type="button"
                  className="merge-aside-item"
                  title={p}
                  disabled={busy || done}
                  aria-current={p === path ? "true" : undefined}
                  data-done={done || undefined}
                  onClick={() => open(p)}
                >
                  <span className="merge-aside-item-icon">
                    {done ? (
                      <IconCheck size={13} className="text-ok" />
                    ) : (
                      <span className="merge-dot warn" aria-hidden="true" />
                    )}
                    <FileTypeBadge fileName={p} />
                  </span>
                  <span className="merge-aside-item-text">
                    <span className="merge-aside-item-name">{name}</span>
                    {dir && <span className="merge-aside-item-dir">{dir}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        {!current ? (
          <div className="merge-center-state">
            <IconCheck size={20} className="text-ok" />
            <p className="text-ui font-medium text-ink-strong">{msg("此文件已在外部处理")}</p>
            <button type="button" className="merge-secondary" onClick={close}>
              {msg("返回改动")}
            </button>
          </div>
        ) : selected?.data ? (
          <Document key={path} {...props} file={selected.data} headerSlot={headerSlot} />
        ) : (
          <div className="merge-center-state">
            {selected?.error ? (
              <>
                <IconAlertTriangle size={20} className="text-danger" />
                <p className="max-w-md text-ui-sm text-danger">{selected.error}</p>
              </>
            ) : (
              <>
                <span className="merge-spin" style={{ width: 18, height: 18 }} aria-hidden="true" />
                <p className="text-ui-sm">{msg("正在读取冲突版本…")}</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function asLines(text: string) {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
}

function hasTextSelection(): boolean {
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

const CodeLines = memo(function CodeLines({ path, text }: { path: string; text: string }) {
  const lines = useMemo(() => asLines(text), [text]);
  const highlighted = useMemo(() => highlightCodeLines(lines, { filePath: path }), [lines, path]);
  return (
    <>
      {lines.map((line, i) => (
        <div className="merge-line" key={i}>
          <span className="merge-num" aria-hidden="true" />
          {highlighted?.[i] !== undefined ? (
            <span dangerouslySetInnerHTML={{ __html: highlighted[i] }} />
          ) : (
            <span>{line}</span>
          )}
        </div>
      ))}
    </>
  );
});

const Code = memo(function Code({ path, text, start }: { path: string; text: string; start: number }) {
  return (
    <div
      className={`${highlightContainerClass({ filePath: path })} merge-code-lines`}
      style={{ counterReset: `merge-line ${start - 1}` }}
    >
      <CodeLines path={path} text={text} />
    </div>
  );
});

const Input = memo(function Input({
  text,
  update,
  start,
  path,
  index,
  placeholder,
  autoEdit = false,
  onDoneEditing,
}: {
  text: string;
  update: (value: string) => void;
  start: number;
  path: string;
  index: number;
  placeholder?: string;
  autoEdit?: boolean;
  onDoneEditing?: () => void;
}) {
  useUiLanguage();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(autoEdit);

  useEffect(() => {
    if (autoEdit) setEditing(true);
  }, [autoEdit]);

  useEffect(() => {
    const el = ref.current;
    if (el && editing) {
      el.style.height = "0";
      el.style.height = el.scrollHeight + "px";
    }
  }, [text, editing]);

  const finishEditing = () => {
    setEditing(false);
    onDoneEditing?.();
  };

  if (editing) {
    const lines = asLines(text);
    const displayLines = lines.length > 0 ? lines : [""];
    return (
      <div className="merge-line">
        <span className="merge-num">{displayLines.map((_, i) => i + start).join("\n")}</span>
        <textarea
          autoCorrect="off"
          autoCapitalize="off"
          autoFocus
          aria-label={msg("编辑合并结果 {index}", { index: index + 1 })}
          ref={ref}
          spellCheck={false}
          onBlur={finishEditing}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              finishEditing();
            }
          }}
          value={text}
          onChange={(e) => update(e.target.value)}
        />
      </div>
    );
  }

  return (
    <div
      className="merge-input"
      role="button"
      tabIndex={0}
      title={msg("点击直接编辑合并结果")}
      onClick={() => {
        if (!hasTextSelection()) setEditing(true);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          setEditing(true);
        }
      }}
    >
      {text ? (
        <Code path={path} text={text} start={start} />
      ) : placeholder ? (
        <div className="merge-input-placeholder">
          <IconEdit size={13} className="shrink-0 opacity-75" />
          <span>{placeholder}</span>
        </div>
      ) : (
        <div className="merge-empty-side">{msg("（空内容，点击编辑）")}</div>
      )}
    </div>
  );
});

const ContextSliceRows = memo(function ContextSliceRows({
  lines,
  highlighted,
  start,
  end,
  editTitle,
  onEditSlice,
}: {
  lines: readonly string[];
  highlighted: readonly string[] | null;
  start: number;
  end: number;
  editTitle: string;
  onEditSlice: (start: number, end: number) => void;
}) {
  const rows = [];
  for (let idx = start; idx < end; idx += 1) {
    const html = highlighted?.[idx];
    const line = lines[idx];
    const content =
      html !== undefined ? (
        <span dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <span>{line}</span>
      );
    rows.push(
      <div className="merge-grid merge-context-row" key={idx}>
        <div className="merge-line">
          <span className="merge-num" aria-hidden="true" />
          {content}
        </div>
        <div
          className="merge-line merge-context-mid"
          title={editTitle}
          onClick={() => {
            if (!hasTextSelection()) onEditSlice(start, end);
          }}
        >
          <span className="merge-num" aria-hidden="true" />
          {content}
        </div>
        <div className="merge-line">
          <span className="merge-num" aria-hidden="true" />
          {content}
        </div>
      </div>,
    );
  }
  return <>{rows}</>;
});

function ContextFoldBar({
  hiddenCount,
  direction,
  onExpandStep,
  onExpandAll,
}: {
  hiddenCount: number;
  direction: "up" | "down" | "both";
  onExpandStep: () => void;
  onExpandAll: () => void;
}) {
  useUiLanguage();
  const canStep = hiddenCount > MERGE_CONTEXT_EXPAND_STEP;
  const icon =
    direction === "up" ? (
      <IconChevronUp size={13} />
    ) : direction === "down" ? (
      <IconChevronDown size={13} />
    ) : (
      <IconChevronsUpDown size={13} />
    );
  const label = canStep
    ? direction === "up"
      ? msg("还有 {count} 行未改动代码，向上展开", { count: hiddenCount })
      : msg("还有 {count} 行未改动代码，继续展开", { count: hiddenCount })
    : msg("展开 {count} 行未改动代码", { count: hiddenCount });

  return (
    <div className="merge-fold-bar">
      <button
        type="button"
        className="merge-fold-btn"
        onClick={canStep ? onExpandStep : onExpandAll}
      >
        <span className="merge-fold-icon" aria-hidden="true">
          {icon}
        </span>
        <span>{label}</span>
      </button>
      {canStep && (
        <button type="button" className="merge-fold-all" onClick={onExpandAll}>
          {msg("展开全部")}
        </button>
      )}
    </div>
  );
}

const ContextPart = memo(function ContextPart({
  index,
  path,
  oursText,
  currentText,
  eol,
  oursStart,
  resultStart,
  theirsStart,
  hasPrevConflict,
  hasNextConflict,
  expand,
  onExpand,
  onManual,
}: {
  index: number;
  path: string;
  oursText: string;
  currentText: string;
  eol: string;
  oursStart: number;
  resultStart: number;
  theirsStart: number;
  hasPrevConflict: boolean;
  hasNextConflict: boolean;
  expand?: ContextExpand;
  onExpand: (index: number, patch: Partial<ContextExpand>) => void;
  onManual: (index: number, text: string) => void;
}) {
  useUiLanguage();
  const [editingEdges, setEditingEdges] = useState<{
    oursPrefix: number;
    currentPrefix: number;
    suffixLen: number;
  } | null>(null);

  const oursRaw = useMemo(() => splitRawLines(oursText), [oursText]);
  const oursLines = useMemo(() => oursRaw.map(stripLineEnding), [oursRaw]);
  const currentRaw = useMemo(
    () => (currentText === oursText ? oursRaw : splitRawLines(currentText)),
    [currentText, oursText, oursRaw],
  );
  // Highlight unchanged context once per part and share across all 3 columns.
  const highlighted = useMemo(
    () => highlightCodeLines(oursLines, { filePath: path }),
    [oursLines, path],
  );
  const hlClass = useMemo(() => highlightContainerClass({ filePath: path }), [path]);
  const editTitle = msg("点击直接编辑合并结果");

  const startEditingDirectSlice = useCallback(
    (start: number, end: number) => {
      setEditingEdges({
        oursPrefix: start,
        currentPrefix: start,
        suffixLen: oursRaw.length - end,
      });
    },
    [oursRaw.length],
  );

  const startEditingSuffixSlice = useCallback(
    (start: number, end: number) => {
      const delta = currentRaw.length - oursRaw.length;
      setEditingEdges({
        oursPrefix: start,
        currentPrefix: start + delta,
        suffixLen: oursRaw.length - end,
      });
    },
    [currentRaw.length, oursRaw.length],
  );

  const renderAlignedSlice = (
    slice: ContextSliceRange,
    oStart: number,
    rStart: number,
    tStart: number,
    onEditSlice: (start: number, end: number) => void,
    sliceKey: string,
  ) => (
    <div
      key={sliceKey}
      className={`${hlClass} merge-context-slice`}
      style={{
        counterReset: `merge-ours ${oStart + slice.start - 1} merge-mid ${rStart + slice.start - 1} merge-theirs ${tStart + slice.start - 1}`,
      }}
    >
      <ContextSliceRows
        lines={oursLines}
        highlighted={highlighted}
        start={slice.start}
        end={slice.end}
        editTitle={editTitle}
        onEditSlice={onEditSlice}
      />
    </div>
  );

  // Active inline slice edit OR manually modified context: keep untouched prefix/suffix folded & aligned.
  if (editingEdges || currentText !== oursText) {
    const common = editingEdges ? null : findCommonContextEdges(oursRaw, currentRaw);
    const oursPrefix = Math.min(
      editingEdges ? editingEdges.oursPrefix : common!.prefixLen,
      oursRaw.length,
    );
    const currentPrefix = Math.min(
      editingEdges ? editingEdges.currentPrefix : common!.prefixLen,
      currentRaw.length,
    );
    const suffixLen = Math.min(
      editingEdges ? editingEdges.suffixLen : common!.suffixLen,
      oursRaw.length - oursPrefix,
      currentRaw.length - currentPrefix,
    );
    const prefixAlignedLen = Math.min(oursPrefix, currentPrefix);
    const prefixIsAligned = oursPrefix === currentPrefix;
    const prefixFold = prefixIsAligned
      ? computeContextFold(prefixAlignedLen, hasPrevConflict, true, expand)
      : null;
    const suffixFold = computeContextFold(suffixLen, true, hasNextConflict, expand);
    const oursMid = oursRaw.slice(oursPrefix, oursRaw.length - suffixLen).join("");
    const currentMid = currentRaw.slice(currentPrefix, currentRaw.length - suffixLen).join("");
    const suffixOursBase = oursRaw.length - suffixLen;
    const suffixResultBase = currentRaw.length - suffixLen;

    const updateMid = (nextSliceText: string) => {
      onManual(
        index,
        spliceRawLines(
          currentRaw,
          currentPrefix,
          currentRaw.length - suffixLen,
          nextSliceText,
          eol,
        ),
      );
    };

    return (
      <div className="merge-context-part">
        {prefixFold ? (
          <>
            {prefixFold.top &&
              renderAlignedSlice(
                prefixFold.top,
                oursStart,
                resultStart,
                theirsStart,
                startEditingDirectSlice,
                "pre-top",
              )}
            {prefixFold.hiddenCount > 0 && (
              <ContextFoldBar
                hiddenCount={prefixFold.hiddenCount}
                direction={hasPrevConflict ? "both" : "up"}
                onExpandStep={() =>
                  onExpand(
                    index,
                    hasPrevConflict
                      ? {
                          top: (expand?.top ?? 0) + MERGE_CONTEXT_EXPAND_STEP / 2,
                          bottom: (expand?.bottom ?? 0) + MERGE_CONTEXT_EXPAND_STEP / 2,
                        }
                      : { bottom: (expand?.bottom ?? 0) + MERGE_CONTEXT_EXPAND_STEP },
                  )
                }
                onExpandAll={() => onExpand(index, { all: true })}
              />
            )}
            {prefixFold.bottom &&
              renderAlignedSlice(
                prefixFold.bottom,
                oursStart,
                resultStart,
                theirsStart,
                startEditingDirectSlice,
                "pre-bot",
              )}
          </>
        ) : (
          (oursPrefix > 0 || currentPrefix > 0) && (
            <div className="merge-grid merge-context-edited">
              <div>
                <Code path={path} text={oursRaw.slice(0, oursPrefix).join("")} start={oursStart} />
              </div>
              <div>
                <Code
                  path={path}
                  text={currentRaw.slice(0, currentPrefix).join("")}
                  start={resultStart}
                />
              </div>
              <div>
                <Code
                  path={path}
                  text={oursRaw.slice(0, oursPrefix).join("")}
                  start={theirsStart}
                />
              </div>
            </div>
          )
        )}

        <div className="merge-grid merge-context-edited">
          <div>
            <Code path={path} text={oursMid} start={oursStart + oursPrefix} />
          </div>
          <div>
            <Input
              text={currentMid}
              update={updateMid}
              index={index}
              path={path}
              start={resultStart + currentPrefix}
              autoEdit={Boolean(editingEdges)}
              onDoneEditing={() => setEditingEdges(null)}
            />
          </div>
          <div>
            <Code path={path} text={oursMid} start={theirsStart + oursPrefix} />
          </div>
        </div>

        {suffixFold.top &&
          renderAlignedSlice(
            {
              start: suffixOursBase + suffixFold.top.start,
              end: suffixOursBase + suffixFold.top.end,
            },
            oursStart,
            resultStart + (suffixResultBase - suffixOursBase),
            theirsStart,
            startEditingSuffixSlice,
            "suf-top",
          )}
        {suffixFold.hiddenCount > 0 && (
          <ContextFoldBar
            hiddenCount={suffixFold.hiddenCount}
            direction={hasNextConflict ? "both" : "down"}
            onExpandStep={() =>
              onExpand(
                index,
                hasNextConflict
                  ? {
                      top: (expand?.top ?? 0) + MERGE_CONTEXT_EXPAND_STEP / 2,
                      bottom: (expand?.bottom ?? 0) + MERGE_CONTEXT_EXPAND_STEP / 2,
                    }
                  : { top: (expand?.top ?? 0) + MERGE_CONTEXT_EXPAND_STEP },
              )
            }
            onExpandAll={() => onExpand(index, { all: true })}
          />
        )}
        {suffixFold.bottom &&
          renderAlignedSlice(
            {
              start: suffixOursBase + suffixFold.bottom.start,
              end: suffixOursBase + suffixFold.bottom.end,
            },
            oursStart,
            resultStart + (suffixResultBase - suffixOursBase),
            theirsStart,
            startEditingSuffixSlice,
            "suf-bot",
          )}
      </div>
    );
  }

  // Standard unmodified context: row-aligned 3-column grid with long unchanged spans folded.
  const fold = computeContextFold(oursRaw.length, hasPrevConflict, hasNextConflict, expand);
  const foldDirection = !hasPrevConflict ? "up" : !hasNextConflict ? "down" : "both";
  const expandStep = () => {
    if (foldDirection === "up") {
      onExpand(index, { bottom: (expand?.bottom ?? 0) + MERGE_CONTEXT_EXPAND_STEP });
    } else if (foldDirection === "down") {
      onExpand(index, { top: (expand?.top ?? 0) + MERGE_CONTEXT_EXPAND_STEP });
    } else {
      onExpand(index, {
        top: (expand?.top ?? 0) + MERGE_CONTEXT_EXPAND_STEP / 2,
        bottom: (expand?.bottom ?? 0) + MERGE_CONTEXT_EXPAND_STEP / 2,
      });
    }
  };

  return (
    <div className="merge-context-part">
      {fold.top &&
        renderAlignedSlice(
          fold.top,
          oursStart,
          resultStart,
          theirsStart,
          startEditingDirectSlice,
          "top",
        )}
      {fold.hiddenCount > 0 && (
        <ContextFoldBar
          hiddenCount={fold.hiddenCount}
          direction={foldDirection}
          onExpandStep={expandStep}
          onExpandAll={() => onExpand(index, { all: true })}
        />
      )}
      {fold.bottom &&
        renderAlignedSlice(
          fold.bottom,
          oursStart,
          resultStart,
          theirsStart,
          startEditingDirectSlice,
          "bottom",
        )}
    </div>
  );
});

const ConflictPart = memo(function ConflictPart({
  index,
  hunkNum,
  part,
  current,
  focused,
  path,
  isMergeHead,
  oursStart,
  resultStart,
  theirsStart,
  onFocus,
  onEdit,
  onManual,
}: {
  index: number;
  hunkNum: number;
  part: Part;
  current: Edit;
  focused: boolean;
  path: string;
  isMergeHead: boolean;
  oursStart: number;
  resultStart: number;
  theirsStart: number;
  onFocus: (index: number) => void;
  onEdit: (index: number, value: Edit) => void;
  onManual: (index: number, text: string) => void;
}) {
  useUiLanguage();
  const choiceLabel = (choice: NonNullable<Edit["choice"]>) => {
    switch (choice) {
      case "ours":
        return isMergeHead ? msg("已采用本地") : msg("已采用当前");
      case "theirs":
        return isMergeHead ? msg("已采用远端") : msg("已采用传入");
      case "both":
        return msg("已保留双方");
      case "manual":
        return msg("手动编辑");
    }
  };

  const action = (choice: "ours" | "theirs" | "both") =>
    onEdit(index, { choice, text: choiceText(part, choice) });
  const updateManual = useCallback((text: string) => onManual(index, text), [index, onManual]);
  const pickedOurs = current.choice === "ours" || current.choice === "both";
  const pickedTheirs = current.choice === "theirs" || current.choice === "both";
  const cls =
    "merge-grid merge-conflict-part" +
    (current.choice ? " chosen" : "") +
    (focused ? " focused" : "");

  return (
    <div className={cls} data-block={index} onClick={() => onFocus(index)}>
      {/* Ours (Left) */}
      <div className="merge-hunk-cell" data-picked={pickedOurs || undefined}>
        <div className="merge-hunk-bar">
          <span className="merge-hunk-index">#{hunkNum}</span>
          <span className="flex-1" />
          {pickedOurs ? (
            <button
              type="button"
              className="merge-side-action ours"
              title={isMergeHead ? msg("仅采用本地版本") : msg("仅采用当前版本")}
              onClick={(e) => {
                e.stopPropagation();
                action("ours");
              }}
            >
              <span className="merge-side-picked ours">
                <IconCheck size={11} />
                {msg("已采用")}
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="merge-side-action ours"
              onClick={(e) => {
                e.stopPropagation();
                action("ours");
              }}
            >
              {isMergeHead ? msg("采用本地") : msg("采用当前")}
              <IconArrowRight size={13} />
            </button>
          )}
        </div>
        <div className="merge-hunk-code">
          {part.ours ? (
            <Code path={path} text={part.ours} start={oursStart} />
          ) : (
            <div className="merge-empty-side">{msg("（此侧已删除）")}</div>
          )}
        </div>
      </div>

      {/* Result (Center) */}
      <div className="merge-hunk-cell">
        <div className="merge-hunk-bar">
          <span className={`merge-hunk-status ${current.choice ? "resolved" : "pending"}`}>
            {current.choice ? (
              <IconCheck size={12} className="shrink-0" />
            ) : (
              <span className="merge-dot warn" aria-hidden="true" />
            )}
            <span className="truncate">
              {current.choice ? choiceLabel(current.choice) : msg("待解决")}
            </span>
          </span>

          <span className="flex-1" />

          {!current.choice && !!part.initial && (
            <button
              type="button"
              className="merge-hunk-ghost"
              onClick={(e) => {
                e.stopPropagation();
                onManual(index, current.text);
              }}
            >
              {msg("保留工作区")}
            </button>
          )}

          {current.choice ? (
            <button
              type="button"
              className="merge-hunk-ghost"
              onClick={(e) => {
                e.stopPropagation();
                onEdit(index, { text: part.initial });
              }}
            >
              {msg("重选")}
            </button>
          ) : (
            <button
              type="button"
              className="merge-hunk-ghost"
              onClick={(e) => {
                e.stopPropagation();
                action("both");
              }}
            >
              {msg("保留双方")}
            </button>
          )}
        </div>

        <div className="merge-hunk-code">
          <Input
            text={current.text}
            update={updateManual}
            index={index}
            path={path}
            start={resultStart}
            placeholder={!current.choice ? msg("选择左侧或右侧方案，或点击此处直接编辑…") : undefined}
          />
        </div>
      </div>

      {/* Theirs (Right) */}
      <div className="merge-hunk-cell" data-picked={pickedTheirs || undefined}>
        <div className="merge-hunk-bar">
          {pickedTheirs ? (
            <button
              type="button"
              className="merge-side-action theirs"
              title={isMergeHead ? msg("仅采用远端版本") : msg("仅采用传入版本")}
              onClick={(e) => {
                e.stopPropagation();
                action("theirs");
              }}
            >
              <span className="merge-side-picked theirs">
                <IconCheck size={11} />
                {msg("已采用")}
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="merge-side-action theirs"
              onClick={(e) => {
                e.stopPropagation();
                action("theirs");
              }}
            >
              <IconArrowLeft size={13} />
              {isMergeHead ? msg("采用远端") : msg("采用传入")}
            </button>
          )}
        </div>
        <div className="merge-hunk-code">
          {part.theirs ? (
            <Code path={path} text={part.theirs} start={theirsStart} />
          ) : (
            <div className="merge-empty-side">{msg("（此侧已删除）")}</div>
          )}
        </div>
      </div>
    </div>
  );
});

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function Document(props: Props & { file: MergeConflict; headerSlot: HTMLDivElement | null }) {
  useUiLanguage();
  const { file, repo, path, cwd, close, open, refresh, busy, setBusy, headerSlot } = props;
  const key = draftKey(repo.absPath, path);
  const parts = useMemo(() => parseMerge(file), [file]);
  const blocks = useMemo(() => parts.flatMap((p, i) => (p.conflict ? [i] : [])), [parts]);
  const hunkNumByPart = useMemo(() => {
    const map = new Map<number, number>();
    blocks.forEach((partIdx, idx) => map.set(partIdx, idx + 1));
    return map;
  }, [blocks]);
  const [saved, setSaved] = useState(() => drafts.get(key));
  const stale = !!saved && saved.version !== file.version;
  const edits = useMemo(
    () => (saved && !stale ? saved.edits : editsFor(parts)),
    [saved, stale, parts],
  );
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const remaining = blocks.filter((i) => !edits[i].choice);
  const [focus, setFocus] = useState(remaining[0] ?? blocks[0]);
  const [error, setError] = useState("");
  const [expandedState, setExpandedState] = useState<{
    version: string;
    map: Record<number, ContextExpand>;
  }>(() => ({ version: file.version, map: {} }));
  const expandedMap = expandedState.version === file.version ? expandedState.map : {};
  const past = useRef<Edit[][]>([]);
  const future = useRef<Edit[][]>([]);
  const area = useRef<HTMLDivElement>(null);
  const nextPath = props.conflictSource?.pendingPaths
    ? props.conflictSource.pendingPaths.find((p) => p !== path)
    : conflicts(repo).find((f) => f.path !== path)?.path;
  const eol = file.working?.includes("\r\n") ? "\r\n" : "\n";
  const isMergeHead = Boolean(repo.mergeHead);
  const special = file.binary || !file.hasOurs || !file.hasTheirs;

  const jump = useCallback((i: number, behavior: ScrollBehavior = "smooth") => {
    setFocus(i);
    requestAnimationFrame(() =>
      area.current?.querySelector(`[data-block="${i}"]`)?.scrollIntoView({
        block: "center",
        behavior,
      }),
    );
  }, []);

  const nav = useCallback(
    (step: number) => {
      if (!blocks.length) return;
      const index = blocks.indexOf(focus) + step;
      if (index >= 0 && index < blocks.length) jump(blocks[index], "smooth");
      else {
        const files = conflicts(repo);
        const pos = files.findIndex((f) => f.path === path);
        if (files.length > 1) open(files[(pos + step + files.length) % files.length].path);
        else jump(step > 0 ? blocks[0] : blocks[blocks.length - 1], "smooth");
      }
    },
    [blocks, focus, jump, repo, path, open],
  );

  useEffect(() => {
    past.current = [];
    future.current = [];
    if (remaining[0] !== undefined || blocks[0] !== undefined) {
      jump(remaining[0] ?? blocks[0], "instant");
    }
  }, [file.version]);

  const record = useCallback(
    (changes: Edit[]) => {
      const draft = { version: file.version, edits: changes };
      drafts.set(key, draft);
      setSaved(draft);
      setError("");
    },
    [file.version, key],
  );

  const edit = useCallback(
    (i: number, value: Edit) => {
      const currentEdits = editsRef.current;
      past.current = [...past.current.slice(-49), currentEdits];
      future.current = [];
      record(currentEdits.map((e, j) => (j === i ? value : e)));
      if (parts[i]?.conflict) setFocus(i);
    },
    [parts, record],
  );

  const undo = useCallback(
    (redo = false) => {
      const prev = (redo ? future : past).current.pop();
      if (!prev) return;
      (redo ? past : future).current.push(editsRef.current);
      record(prev);
    },
    [record],
  );

  const manual = useCallback(
    (i: number, text: string) => {
      edit(i, { text: text.replace(/\r?\n/g, eol), choice: "manual" });
    },
    [edit, eol],
  );

  const handleExpand = useCallback(
    (partIndex: number, patch: Partial<ContextExpand>) => {
      setExpandedState((prev) => {
        const base = prev.version === file.version ? prev.map : {};
        const prevEntry = base[partIndex] ?? { top: 0, bottom: 0 };
        return {
          version: file.version,
          map: {
            ...base,
            [partIndex]: { ...prevEntry, ...patch },
          },
        };
      });
    },
    [file.version],
  );

  // Keyboard ergonomics: Cmd+Z / Cmd+Shift+Z for undo/redo, Alt+Up/Down to step conflicts
  useEffect(() => {
    if (special || stale) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "INPUT" ||
        target?.isContentEditable;
      if (inField) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo(e.shiftKey);
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key === "ArrowUp") {
        e.preventDefault();
        nav(-1);
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.key === "ArrowDown") {
        e.preventDefault();
        nav(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [special, stale, undo, nav]);

  async function save(result: MergeResolution) {
    if (busy || stale) return;
    setBusy(true);
    setError("");
    try {
      if (props.conflictSource) {
        await props.conflictSource.resolve(path, file.version, result);
      } else {
        await bridge.gitMerge(cwd, repo.relPath, {
          kind: "resolve",
          path,
          version: file.version,
          result,
        });
      }
      drafts.delete(key);
      if (nextPath) open(nextPath);
      else {
        setBusy(false);
        close();
        useApp
          .getState()
          .showToast(
            props.conflictSource?.resolvedToast ??
              (isMergeHead ? msg("冲突已解决，等待确认合并") : msg("冲突已解决，文件已暂存")),
            "info",
          );
      }
    } catch (e) {
      setError(mergeError(e));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const [selection, setSelection] = useState<{ version: string; side: "ours" | "theirs" }>();
  const side = selection?.version === file.version ? selection.side : undefined;
  const position = Math.max(0, blocks.indexOf(focus));
  const nums = [1, 1, 1];

  const headerControls =
    !special && !stale && headerSlot
      ? createPortal(
          <>
            <div className="merge-nav-group">
              <button
                type="button"
                className="merge-icon-btn"
                disabled={!past.current.length}
                title={msg("撤销 (⌘Z)")}
                aria-label={msg("撤销")}
                onClick={() => undo()}
              >
                <IconUndo size={14} />
              </button>
              <button
                type="button"
                className="merge-icon-btn"
                disabled={!future.current.length}
                title={msg("重做 (⇧⌘Z)")}
                aria-label={msg("重做")}
                onClick={() => undo(true)}
              >
                <IconUndo size={14} className="-scale-x-100" />
              </button>
            </div>

            {blocks.length > 0 && (
              <>
                <span className="merge-divider-v" aria-hidden="true" />
                <div className="merge-nav-group">
                  <button
                    type="button"
                    className="merge-icon-btn"
                    title={msg("上一处冲突 (⌥↑)")}
                    aria-label={msg("上一处冲突")}
                    disabled={busy}
                    onClick={() => nav(-1)}
                  >
                    <IconArrowUp size={14} />
                  </button>
                  <span className="merge-nav-counter">
                    {position + 1} / {blocks.length}
                  </span>
                  <button
                    type="button"
                    className="merge-icon-btn"
                    title={msg("下一处冲突 (⌥↓)")}
                    aria-label={msg("下一处冲突")}
                    disabled={busy}
                    onClick={() => nav(1)}
                  >
                    <IconArrowDown size={14} />
                  </button>
                </div>
              </>
            )}
            <span className="merge-divider-v" aria-hidden="true" />
          </>,
          headerSlot,
        )
      : null;

  const renderPart = (p: Part, i: number) => {
    const current = edits[i];
    const oursStart = nums[0];
    const resultStart = nums[1];
    const theirsStart = nums[2];
    nums[0] += countLines(p.ours);
    nums[1] += countLines(current.text);
    nums[2] += countLines(p.theirs);

    if (!p.conflict) {
      return (
        <ContextPart
          key={i}
          index={i}
          path={path}
          oursText={p.ours}
          currentText={current.text}
          eol={eol}
          oursStart={oursStart}
          resultStart={resultStart}
          theirsStart={theirsStart}
          hasPrevConflict={i > 0}
          hasNextConflict={i < parts.length - 1}
          expand={expandedMap[i]}
          onExpand={handleExpand}
          onManual={manual}
        />
      );
    }

    return (
      <ConflictPart
        key={i}
        index={i}
        hunkNum={hunkNumByPart.get(i) ?? 1}
        part={p}
        current={current}
        focused={focus === i}
        path={path}
        isMergeHead={isMergeHead}
        oursStart={oursStart}
        resultStart={resultStart}
        theirsStart={theirsStart}
        onFocus={setFocus}
        onEdit={edit}
        onManual={manual}
      />
    );
  };

  return (
    <div className="merge-doc" aria-busy={busy}>
      {headerControls}

      {/* Calm, balanced 3-way column header */}
      <div className="merge-grid merge-labels">
        <div className="merge-label-col">
          <span className="merge-label-title">
            <span className="merge-dot blue" aria-hidden="true" />
            <span>{isMergeHead ? msg("本地版本") : msg("当前版本")}</span>
          </span>
          <span className="merge-ref-chip" title={repo.branch}>
            {repo.branch}
          </span>
        </div>

        <div className="merge-label-col">
          <span className="merge-label-title">
            <IconGitBranch size={13} className="shrink-0 text-muted" />
            <span>{msg("合并结果")}</span>
          </span>
          {special ? (
            <span className="merge-result-badge neutral">{msg("选择保留版本")}</span>
          ) : stale ? (
            <span className="merge-result-badge warn">{msg("文件已更新")}</span>
          ) : remaining.length > 0 ? (
            <span className="merge-result-badge warn">{msg("{count} 处待解决", { count: remaining.length })}</span>
          ) : (
            <span className="merge-result-badge ok">
              <IconCheck size={11} />
              {msg("全部已解决")}
            </span>
          )}
        </div>

        <div className="merge-label-col">
          <span className="merge-label-title">
            <span className="merge-dot ok" aria-hidden="true" />
            <span>{isMergeHead ? msg("远端版本") : msg("传入版本")}</span>
          </span>
          <span className="merge-ref-chip" title={repo.mergeHead ?? "Stage 3"}>
            {repo.mergeHead?.slice(0, 10) ?? "Stage 3"}
          </span>
        </div>
      </div>

      {/* Main Content: Stale Draft / Special Conflict / 3-Way Code */}
      {stale && saved ? (
        <div className="merge-stale-wrap">
          <div className="merge-stale-card">
            <div className="merge-row">
              <span className="merge-card-tile" aria-hidden="true">
                <IconAlertTriangle size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-ui font-semibold text-ink-strong">
                  {msg("文件已在外部修改，无法直接覆盖")}
                </h3>
                <p className="mt-0.5 text-ui-xs text-muted">
                  {msg("以下为此前保留的手动合并草稿。你可以先复制备份，再加载最新版本继续处理。")}
                </p>
              </div>
            </div>
            <pre>{saved.edits.map((e) => e.text).join("")}</pre>
            <div className="merge-row justify-end">
              <button
                type="button"
                className="merge-ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(saved.edits.map((e) => e.text).join(""));
                  useApp.getState().showToast(msg("已复制草稿内容"), "info");
                }}
              >
                <IconCopy size={13} />
                {msg("复制草稿")}
              </button>
              <button
                type="button"
                className="merge-primary"
                onClick={() => {
                  drafts.delete(key);
                  setSaved(undefined);
                }}
              >
                {msg("放弃草稿，加载最新版本")}
              </button>
            </div>
          </div>
        </div>
      ) : special ? (
        <div className="merge-special-wrap">
          <div className="merge-special-panel">
            <div className="merge-special-head">
              <span className="merge-card-tile" aria-hidden="true">
                <IconAlertTriangle size={16} />
              </span>
              <div>
                <h2 className="text-[14px] font-semibold text-ink-strong">
                  {!file.hasOurs || !file.hasTheirs
                    ? msg("一侧已删除此文件，请选择最终状态")
                    : msg("二进制、大文件或非 UTF-8 文件，请选择保留版本")}
                </h2>
                <p className="mt-1 text-ui-xs text-muted">
                  {msg("无法逐行进行文本三方合并，请从下方选择要保留的完整版本。")}
                </p>
              </div>
            </div>

            <div className="merge-special-grid">
              {(["ours", "theirs"] as const).map((k) => {
                const exists = k === "ours" ? file.hasOurs : file.hasTheirs;
                const selectedCard = side === k;
                const cardLabel =
                  k === "ours"
                    ? exists
                      ? isMergeHead
                        ? msg("保留本地版本")
                        : msg("保留当前版本")
                      : isMergeHead
                        ? msg("按本地版本删除文件")
                        : msg("按当前版本删除文件")
                    : exists
                      ? isMergeHead
                        ? msg("保留远端版本")
                        : msg("保留传入版本")
                      : isMergeHead
                        ? msg("按远端版本删除文件")
                        : msg("按传入版本删除文件");
                return (
                  <button
                    key={k}
                    type="button"
                    className="merge-choice-card"
                    data-selected={selectedCard || undefined}
                    onClick={() => setSelection({ version: file.version, side: k })}
                  >
                    <div className="merge-row w-full justify-between">
                      <span className="merge-row">
                        <span
                          className={`merge-dot ${k === "ours" ? "blue" : "ok"}`}
                          aria-hidden="true"
                        />
                        <strong className="text-ui font-semibold text-ink-strong">
                          {cardLabel}
                        </strong>
                      </span>
                      {selectedCard && (
                        <span className="merge-result-badge ok">
                          <IconCheck size={11} />
                          {msg("已选择")}
                        </span>
                      )}
                    </div>
                    {exists && !file.binary && file[k] ? (
                      <pre>{file[k]}</pre>
                    ) : (
                      <p className="m-0 text-ui-xs text-muted">
                        {exists
                          ? msg("二进制或大文件内容，无法直接预览。")
                          : msg("此操作将在合并结果中移除 {path}。", { path })}
                      </p>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="merge-scroll" ref={area}>
          {parts.map(renderPart)}
        </div>
      )}

      {/* Error Banner */}
      {error && (
        <div className="merge-error-bar" role="alert">
          <IconAlertTriangle size={14} className="shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            className="merge-icon-btn sm text-danger hover:bg-danger-soft"
            aria-label={msg("关闭错误提示")}
            onClick={() => setError("")}
          >
            <IconX size={13} />
          </button>
        </div>
      )}

      {/* Footer Action Bar */}
      <footer className="merge-footer">
        {!special && !stale && (
          <>
            {remaining.length ? (
              <span className="merge-footer-status warn">
                <span className="merge-dot warn" aria-hidden="true" />
                <span>{msg("剩余 {count} 处冲突待解决", { count: remaining.length })}</span>
              </span>
            ) : (
              <span className="merge-footer-status ok">
                <IconCheck size={14} />
                <span>{msg("所有冲突已处理，可以暂存")}</span>
              </span>
            )}
            <span className="merge-footer-hints" aria-hidden="true">
              <span className="merge-footer-hint-item">
                <KbdChip>⌥↑↓</KbdChip>
                <span>{msg("切换冲突")}</span>
              </span>
              <span className="merge-footer-hint-item">
                <KbdChip>⌘Z</KbdChip>
                <span>{msg("撤销")}</span>
              </span>
            </span>
          </>
        )}
        <span className="flex-1" />
        <button type="button" className="merge-ghost" disabled={busy} onClick={close}>
          {msg("稍后处理")}
        </button>
        <button
          type="button"
          className="merge-primary"
          disabled={busy || stale || (special ? !side : !!remaining.length)}
          title={
            !special && remaining.length > 0
              ? msg("请先处理剩余的 {count} 处冲突", { count: remaining.length })
              : undefined
          }
          onClick={() =>
            void save(
              special && side
                ? { kind: side }
                : { kind: "text", text: mergeText(parts, edits, eol) },
            )
          }
        >
          {busy ? (
            <span className="merge-spin" aria-hidden="true" />
          ) : (
            <IconCheck size={13} />
          )}
          {busy ? msg("正在暂存…") : nextPath ? msg("应用并下一个") : msg("应用并返回改动")}
        </button>
      </footer>
    </div>
  );
}
