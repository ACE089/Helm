import {
  memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useApp } from "../app-store";
import type { FileGutterMarker } from "../git/hunk-revert";
import { applyWordHighlightsToHtml, computeWordDiff } from "../git/word-diff";
import { msg } from "../locale";
import { visualColumnOf } from "./code-editor-decorations";
import { IconFileDiff, IconUndo, IconX } from "./Icons";
import { highlightCodeLines, highlightContainerClass } from "./syntax-highlight";

interface GutterProps {
  markers: readonly FileGutterMarker[];
  rowHeight: number;
  offsets: readonly number[] | null;
  startIndex: number;
  endIndex: number;
  language: string | null;
  containerRef: RefObject<HTMLDivElement | null>;
  onRevert?: (marker: FileGutterMarker) => void;
  onOpenFileDiff?: () => void;
}

interface PreviewAnchor {
  marker: FileGutterMarker;
  button: HTMLButtonElement;
  offsetY: number;
  index: number;
}

function markerTitle(marker: FileGutterMarker) {
  const { kind, startLine: start, endLine: end } = marker;
  if (kind === "delete") {
    return msg("第 {line} 行附近有删除", { line: start });
  }
  if (start === end) {
    return kind === "add" ? msg("新增第 {line} 行", { line: start }) : msg("修改第 {line} 行", { line: start });
  }
  return kind === "add" ? msg("新增第 {start}–{end} 行", { start, end }) : msg("修改第 {start}–{end} 行", { start, end });
}

// Only materialize buttons for runs intersecting the mounted slice. A run
// crossing several virtual chunks still has one hit area and one hover state.
export const FileChangeGutter = memo(function FileChangeGutter({
  markers, rowHeight, offsets, startIndex, endIndex, language, containerRef, onRevert, onOpenFileDiff,
}: GutterProps) {
  const [anchor, setAnchor] = useState<PreviewAnchor | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const top = (index: number) => offsets?.[index] ?? index * rowHeight;

  useLayoutEffect(() => setAnchor(null), [markers]);

  useEffect(() => {
    if (!anchor) return;
    const container = containerRef.current;
    const close = () => setAnchor(null);
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !anchor.button.contains(target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
      anchor.button.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("keydown", escape, true);
    container?.addEventListener("scroll", close, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("keydown", escape, true);
      container?.removeEventListener("scroll", close);
    };
  }, [anchor, containerRef]);

  let lo = 0;
  let hi = markers.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (markers[mid].endLine <= startIndex) lo = mid + 1;
    else hi = mid;
  }
  const buttons = [];
  for (let i = lo; i < markers.length && markers[i].startLine <= endIndex; i++) {
    const marker = markers[i];
    const deletion = marker.kind === "delete";
    const after = deletion && marker.newStartIndex === marker.startLine;
    const start = top(marker.startLine - 1);
    const end = top(marker.endLine);
    const label = markerTitle(marker);
    buttons.push(
      <button
        type="button"
        key={i}
        className="code-git-gutter-bar"
        data-kind={marker.kind}
        data-edge={deletion ? (after ? "bottom" : "top") : undefined}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={anchor?.marker === marker}
        style={{ top: after ? end - 12 : start, height: deletion ? 12 : end - start }}
        onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
        onMouseUp={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          if (anchor?.marker === marker) {
            setAnchor(null);
            return;
          }
          const button = event.currentTarget;
          const rect = button.getBoundingClientRect();
          const offsetY = event.detail ? event.clientY - rect.top : Math.min(rowHeight / 2, rect.height / 2);
          let index = marker.startLine - 1;
          let limit = marker.endLine - 1;
          while (index < limit) {
            const mid = (index + limit + 1) >>> 1;
            if (top(mid) <= start + offsetY) index = mid;
            else limit = mid - 1;
          }
          setAnchor({ marker, button, offsetY, index: index - marker.startLine + 1 });
        }}
      />,
    );
  }
  return (
    <>
      {buttons}
      {anchor && createPortal(
        <GutterPreview
          key={anchor.marker.hunkIndex + "-" + anchor.marker.startLine}
          anchor={anchor}
          panelRef={panelRef}
          language={language}
          onClose={() => setAnchor(null)}
          onRevert={onRevert}
          onOpenFileDiff={onOpenFileDiff}
        />,
        document.body,
      )}
    </>
  );
});

const CHUNK_SIZE = 48;

interface PreviewChunkProps {
  marker: FileGutterMarker;
  language: string | null;
  start: number;
  end: number;
  target: number;
}

const PreviewChunk = memo(function PreviewChunk({ marker, language, start, end, target }: PreviewChunkProps) {
  const diffWordHighlight = useApp((s) => s.settings.diffWordHighlight);
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === "undefined" || (start <= target + CHUNK_SIZE && target < end + CHUNK_SIZE),
  );
  useLayoutEffect(() => {
    const el = ref.current;
    if (visible || !el) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    }, { root: el.parentElement, rootMargin: "500px 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);
  if (!visible) {
    const rows = Math.max(0, Math.min(end, marker.oldLines.length) - start)
      + Math.max(0, Math.min(end, marker.newLines.length) - start);
    return <div ref={ref} style={{ height: `calc(${rows} * (var(--code-line-height) + 2px))` }} />;
  }
  const oldHtml = highlightCodeLines(marker.oldLines.slice(start, end), { language });
  const newHtml = highlightCodeLines(marker.newLines.slice(start, end), { language });
  const rows = [];
  for (let i = start; i < end; i++) {
    const oldLine = marker.oldLines[i];
    const newLine = marker.newLines[i];
    const diff =
      diffWordHighlight &&
      oldLine !== undefined &&
      newLine !== undefined &&
      oldLine.trim().length > 0 &&
      newLine.trim().length > 0
        ? computeWordDiff(oldLine, newLine)
        : null;
    const row = (before: boolean, text: string, html: string | undefined) => {
      const ranges = before ? diff?.delRanges : diff?.addRanges;
      return (
        <div className="code-change-row" data-side={before ? "old" : "new"}>
          <span className="code-change-number" aria-hidden="true">
            {before ? marker.oldStartLine + i : marker.startLine + i}
            <span>{before ? "−" : "+"}</span>
          </span>
          <span
            className="min-w-0 flex-1 select-text whitespace-pre-wrap [overflow-wrap:anywhere]"
            dangerouslySetInnerHTML={{ __html: applyWordHighlightsToHtml(html ?? null, text, ranges ?? [], "code-change-word") }}
          />
        </div>
      );
    };
    rows.push(
      <div key={i} data-target={i === target || undefined}>
        {oldLine !== undefined && row(true, oldLine, oldHtml?.[i - start])}
        {newLine !== undefined && row(false, newLine, newHtml?.[i - start])}
      </div>,
    );
  }
  return <div ref={ref}>{rows}</div>;
});

export function GutterPreviewBody({ marker, language, target }: Pick<PreviewChunkProps, "marker" | "language" | "target">) {
  const count = Math.max(marker.oldLines.length, marker.newLines.length);
  const chunks = [];
  for (let start = 0; start < count; start += CHUNK_SIZE) {
    chunks.push(
      <PreviewChunk key={start} marker={marker} language={language} start={start} end={Math.min(count, start + CHUNK_SIZE)} target={target} />,
    );
  }
  return <>{chunks}</>;
}

function GutterPreview({
  anchor, panelRef, language, onRevert, onOpenFileDiff, onClose,
}: Pick<GutterProps, "language" | "onRevert" | "onOpenFileDiff"> & {
  anchor: PreviewAnchor;
  panelRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const { marker, index, button } = anchor;
  const bodyRef = useRef<HTMLDivElement>(null);
  const columns = useMemo(() => {
    let longest = 0;
    for (const lines of [marker.oldLines, marker.newLines]) {
      for (const line of lines) {
        longest = Math.max(longest, visualColumnOf(line, 120));
        if (longest >= 120) return 120;
      }
    }
    return longest;
  }, [marker]);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const body = bodyRef.current;
    if (!panel || !body) return;
    const place = () => {
      const rect = button.getBoundingClientRect();
      const y = rect.top + anchor.offsetY;
      const inset = 12;
      const height = panel.offsetHeight;
      const above = y - height - 14;
      const below = y + 14;
      const preferred = below + height <= window.innerHeight - inset || above < inset ? below : above;
      panel.style.left = Math.max(inset, Math.min(rect.right + 6, window.innerWidth - panel.offsetWidth - inset)) + "px";
      panel.style.top = Math.max(inset, Math.min(preferred, window.innerHeight - height - inset)) + "px";
    };
    place();
    const target = body.querySelector<HTMLElement>("[data-target]");
    if (target) {
      body.scrollTop = Math.max(0, target.offsetTop - Math.max(0, (body.clientHeight - target.offsetHeight) / 2));
    }
    body.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(button);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor, button, panelRef]);

  const digits = String(Math.max(marker.endLine, marker.oldStartLine + marker.oldLines.length - 1)).length;
  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={msg("改动块预览")}
      data-kind={marker.kind}
      style={{ width: `clamp(500px, calc(${columns}ch + 100px), 1100px)` }}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseMove={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onCopy={(event) => event.stopPropagation()}
      className="code-change-preview popover-panel fixed z-50 flex min-h-0 flex-col overflow-hidden font-mono text-code"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line py-1.5 pl-3.5 pr-2 font-sans">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-ui-xs">
          <span className="font-medium text-ink-strong">{markerTitle(marker)}</span>
          {marker.kind === "modify" && (
            <div className="code-change-legend flex gap-2 tabular-nums">
              <span className="text-muted">{msg("修改前")} −{marker.oldLines.length}</span>
              <span className="text-blue">{msg("修改后")} +{marker.newLines.length}</span>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {onRevert && !marker.truncated && (
            <button
              type="button"
              onClick={() => { onClose(); onRevert(marker); }}
              title={msg("还原此改动块")}
              aria-label={msg("还原此改动块")}
              className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-danger"
            >
              <IconUndo size={14} />
              <span>{msg("还原此块")}</span>
            </button>
          )}
          {onOpenFileDiff && (
            <button
              type="button"
              onClick={() => { onClose(); onOpenFileDiff(); }}
              title={msg("在 Diff 中查看")}
              aria-label={msg("在 Diff 中查看")}
              className="flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFileDiff size={15} />
            </button>
          )}
          <button
            type="button"
            onClick={() => { onClose(); button.focus({ preventScroll: true }); }}
            title={msg("关闭")}
            aria-label={msg("关闭")}
            className="flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={14} />
          </button>
        </div>
      </div>
      <div
        ref={bodyRef}
        tabIndex={-1}
        className={`code-change-body relative min-h-0 overflow-y-auto overscroll-contain py-1.5 font-mono outline-none ${highlightContainerClass({ language })}`}
        style={{ "--change-digits": `${Math.max(2, digits)}ch` } as React.CSSProperties}
      >
        <GutterPreviewBody marker={marker} language={language} target={index} />
        {marker.truncated && (
          <div className="px-3 py-1 font-sans text-ui-xs text-muted">{msg("Diff 内容超过截断上限，仅展示前段内容。")}</div>
        )}
      </div>
    </div>
  );
}
