import { createContext, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import type { GitDiffBlame, GitFileDiff } from "../bridge/types";
import type { ResolvedDiffContextSource } from "../git/diff-context";
import { formatCodeRefText, type CodeRefData } from "../chat/composer-model";
import { msg } from "../locale";
import { blameCellBackground, buildBlameLineMap, formatBlameDateTime, type BlameLineEntry } from "./file-blame";
import { resolveDiffCodeRefContext } from "./code-ref-context";
import { CodeRefChipIcon } from "./CodeRefChip";
import { IconCheck, IconCopy, IconGitGraph, IconPlus, IconRefresh, IconWrapText } from "./Icons";
import { writeClipboardText } from "./clipboard";
import { clampPopoverPosition } from "./quote-menu-position";
import { isImeComposing } from "./ime";

interface BlameColumns {
  old: (BlameLineEntry | null)[];
  new: (BlameLineEntry | null)[];
  loading: boolean;
  open: (entry: BlameLineEntry, target: HTMLElement) => void;
}
const DiffBlameContext = createContext<BlameColumns | null>(null);

export function DiffBlameCell({ side, line }: { side: "old" | "new"; line: number | null }) {
  const columns = useContext(DiffBlameContext);
  if (!columns) return null;
  const entry = line === null ? null : columns[side][line - 1];
  return <button type="button" disabled={!entry} data-diff-blame-side={side} data-diff-blame-line={line ?? undefined}
    onClick={event => { if (entry) columns.open(entry, event.currentTarget); }}
    style={{ background: entry ? blameCellBackground(entry.heatLevel, false) : undefined }}
    className="inline-flex h-[var(--code-line-height)] w-[168px] shrink-0 select-none items-start gap-2 overflow-hidden px-2 text-left text-code-sm leading-[var(--code-line-height)] text-muted hover:text-ink disabled:opacity-100"
    title={entry?.committed ? `${entry.range.hash.slice(0, 8)} · ${entry.authorLabel} · ${entry.range.summary}` : undefined}>
    {entry ? entry.committed ? <><span className="shrink-0">{entry.dateLabel}</span><span className="truncate">{entry.authorLabel}</span></> : msg("未提交") : columns.loading && line !== null ? "…" : ""}
  </button>;
}

export function DiffBlameProvider({ cwd, tabId, repoRelPath, filePath, oldPath, diff, source, wrap, onToggleWrap, disableBlame = false, children }: {
  cwd: string; tabId?: string; repoRelPath: string; filePath: string; diff: GitFileDiff | null;
  oldPath?: string | null;
  source: ResolvedDiffContextSource | null; wrap?: boolean; onToggleWrap?: () => void; disableBlame?: boolean; children: ReactNode;
}) {
  const [enabled, setEnabled] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; data: GitDiffBlame } | null>(null);
  const [loading, setLoading] = useState(false);
  const [menu, setMenu] = useState<{
    left: number;
    top: number;
    selection: string;
    codeRef: CodeRefData | null;
    entry: BlameLineEntry | null;
  } | null>(null);
  const [detail, setDetail] = useState<{ left: number; top: number; entry: BlameLineEntry } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const sourceKey = JSON.stringify(source);
  const key = JSON.stringify([cwd, repoRelPath, filePath, oldPath, sourceKey, diff]);
  const canBlame = Boolean(!disableBlame && diff && bridge?.gitDiffBlame && !diff.isBinary && !diff.isTruncated && diff.hunks.length &&
    (source || diff.hunks.every(hunk => hunk.oldStart === 0 && hunk.oldCount === 0)));

  useEffect(() => { setMenu(null); setDetail(null); }, [key]);
  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => {
    if (!enabled || !canBlame || !diff) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    const resolved = JSON.parse(sourceKey) as ResolvedDiffContextSource | null;
    // A staged rename may be represented as a pure addition by a path-limited
    // diff. Attribute its contents against the previous HEAD path in that case.
    const attributionPath = resolved ? filePath : oldPath || filePath;
    void bridge.gitDiffBlame!(cwd, repoRelPath, attributionPath, resolved?.source ?? null, resolved?.expectedOldBlobOid ?? null, diff.hunks).then(
      data => { if (!cancelled) { setResult({ key, data }); setLoading(false); } },
      error => { if (!cancelled) {
        setLoading(false); setEnabled(false);
        const message = error instanceof Error ? error.message : String(error?.message ?? error);
        useApp.getState().showToast(message, "error");
      } },
    );
    return () => { cancelled = true; };
  }, [enabled, canBlame, key, attempt]);

  useEffect(() => {
    if (!menu && !detail) return;
    const close = () => { setMenu(null); setDetail(null); };
    const onDown = (event: globalThis.MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !detailRef.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault(); event.stopPropagation(); close();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu, detail]);

  const position = (x: number, y: number, width: number, height: number) => clampPopoverPosition({
    x, y, width, height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
  });
  const columns = useMemo<BlameColumns | null>(() => {
    if (!enabled || !canBlame) return null;
    const data = result?.key === key ? result.data : null;
    const map = (ranges: GitDiffBlame["old"]) => buildBlameLineMap(ranges, Math.max(0, ...ranges.map(range => range.startLine + range.lineCount - 1)));
    return { old: map(data?.old ?? []), new: map(data?.new ?? []), loading, open: (entry, target) => {
      const rect = target.getBoundingClientRect();
      setMenu(null); setDetail({ ...position(rect.right + 8, rect.top, 308, 180), entry });
    } };
  }, [enabled, canBlame, result, key, loading]);

  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault(); event.stopPropagation();
    const target = event.target as HTMLElement;
    const cell = target.closest<HTMLElement>("[data-diff-blame-side]");
    const row = target.closest<HTMLElement>("[data-diff-old-line], [data-diff-new-line]");
    const side = cell?.dataset.diffBlameSide ?? (row?.dataset.diffNewLine ? "new" : "old");
    const line = Number(cell?.dataset.diffBlameLine ?? (side === "new" ? row?.dataset.diffNewLine : row?.dataset.diffOldLine));
    const entry = columns?.[side === "old" ? "old" : "new"][line - 1] ?? null;
    const resolved = resolveDiffCodeRefContext({
      cwd,
      repoRelPath,
      filePath,
      oldPath,
      container: root.current,
      eventTarget: target,
      domSelection: typeof window !== "undefined" ? window.getSelection() : null,
      activeElement: typeof document !== "undefined" ? document.activeElement : null,
    });
    setDetail(null);
    setMenu({
      ...position(event.clientX, event.clientY, 212, 290),
      selection: resolved.selectedText,
      codeRef: resolved.codeRef,
      entry,
    });
  };
  const copy = (text: string) => { setMenu(null); void writeClipboardText(text); };
  const itemClass = "flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover disabled:opacity-40";

  return <DiffBlameContext.Provider value={columns}>
    <div ref={root} className="contents" onContextMenu={onContextMenu}>{children}</div>
    {menu && typeof document !== "undefined" && createPortal(
      <div ref={menuRef} role="menu" data-app-context-menu aria-label={msg("代码操作菜单")} style={{ left: menu.left, top: menu.top }}
        className="popover-panel fixed z-[100] flex w-[212px] flex-col gap-0.5 p-1" onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
        <button type="button" role="menuitem" disabled={!menu.selection} onClick={() => copy(menu.selection)} className={itemClass}>
          <IconCopy size={13.5} className="text-muted" />
          <span>{msg("复制")}</span>
        </button>
        {menu.codeRef && (
          <>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const ref = menu.codeRef;
                setMenu(null);
                if (!ref) return;
                useApp.getState().insertCodeRefIntoDraft(ref, tabId);
              }}
              className={itemClass}
            >
              <IconPlus size={13.5} className="text-muted" />
              <span>{msg("添加到对话")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const ref = menu.codeRef;
                setMenu(null);
                if (!ref) return;
                const formatted = formatCodeRefText(ref.path, ref.startLine, ref.endLine);
                void writeClipboardText(formatted).then((ok) => {
                  if (ok) useApp.getState().showToast(msg("已复制代码位置"), "info");
                });
              }}
              className={itemClass}
            >
              <CodeRefChipIcon size={13.5} className="text-muted" />
              <span>{msg("复制代码位置")}</span>
            </button>
          </>
        )}
        {canBlame && <button type="button" role="menuitem" onClick={() => { setMenu(null); setEnabled(value => !value); }} className={itemClass}>
          <IconGitGraph size={13.5} className="text-muted" />
          <span>{enabled ? msg("关闭 Git 批注") : msg("使用 Git 批注")}</span>
        </button>}
        {enabled && canBlame && <button type="button" role="menuitem" disabled={loading} onClick={() => { setMenu(null); setAttempt(value => value + 1); }} className={itemClass}>
          <IconRefresh size={13.5} className="text-muted" />
          <span>{msg("刷新 Git 批注")}</span>
        </button>}
        {menu.entry?.committed && <>
          <button type="button" role="menuitem" onClick={() => copy(menu.entry!.range.hash)} className={itemClass}>
            <IconCopy size={13.5} className="text-muted" />
            <span>{msg("复制提交哈希")}</span>
          </button>
          <button type="button" role="menuitem" onClick={() => copy(menu.entry!.range.summary)} className={itemClass}>
            <IconCopy size={13.5} className="text-muted" />
            <span>{msg("复制提交信息")}</span>
          </button>
        </>}
        {(canBlame || menu.codeRef) && (onToggleWrap || true) && (
          <div className="my-0.5 h-px bg-line" role="separator" />
        )}
        {onToggleWrap && <button type="button" role="menuitemcheckbox" aria-checked={wrap} onClick={() => { setMenu(null); onToggleWrap(); }} className="flex items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover">
          <span className="flex items-center gap-2">
            <IconWrapText size={13.5} className="text-muted" />
            <span>{msg("自动换行")}</span>
          </span>
          {wrap && <IconCheck size={13} className="text-blue" />}
        </button>}
        <button type="button" role="menuitem" onClick={() => copy(filePath)} className={itemClass}>
          <IconCopy size={13.5} className="text-muted" />
          <span>{msg("复制相对路径")}</span>
        </button>
      </div>, document.body)}
    {detail && typeof document !== "undefined" && createPortal(
      <div ref={detailRef} role="dialog" aria-label={msg("提交详情")} style={{ left: detail.left, top: detail.top }}
        className="popover-panel fixed z-[100] w-[308px] max-w-[calc(100vw-16px)] p-3 text-ui-sm text-ink">
        {detail.entry.committed ? <div className="flex flex-col gap-2">
          <button type="button" className="self-start font-mono text-blue hover:underline" onClick={() => void writeClipboardText(detail.entry.range.hash)}>{detail.entry.range.hash.slice(0, 8)}</button>
          <span>{detail.entry.authorLabel} · {formatBlameDateTime(detail.entry.range.authorTime)}</span>
          <span className="max-h-40 overflow-auto whitespace-pre-wrap break-words">{detail.entry.range.summary}</span>
        </div> : msg("未提交")}
      </div>, document.body)}
  </DiffBlameContext.Provider>;
}
