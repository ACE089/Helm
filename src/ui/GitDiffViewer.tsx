import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { GitFileDiff, RepoFileChange, RepoSummary } from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import { buildSplitDiffRows, type SplitDiffCell, type SplitDiffRow } from "../git/split-diff";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconCheckSquare,
  IconColumns,
  IconCopy,
  IconFileDiff,
  IconList,
  IconMaximize,
  IconSparkles,
  IconSquare,
  IconUndo,
  IconWrapText,
} from "./Icons";

export interface GitDiffViewerProps {
  cwd: string;
  repo: RepoSummary;
  file: RepoFileChange;
  isWide: boolean;
  showBackButton?: boolean;
  onBack?: () => void;
  onOpenFullscreen?: () => void;
  onAfterMutate: () => void;
  tabId: string;
  includedInCommit?: boolean;
  onToggleIncludeInCommit?: () => void;
}

function SplitCell({
  cell,
  wrap,
  className = "",
}: {
  cell: SplitDiffCell<"context" | "del" | "add" | "empty">;
  wrap: boolean;
  className?: string;
}) {
  const color = cell.kind === "del" ? "text-danger" : cell.kind === "add" ? "text-ok" : "text-ink";
  const background = cell.kind === "del" ? "bg-danger/10" : cell.kind === "add" ? "bg-ok/10" : cell.kind === "empty" ? "bg-surface/45" : "";
  return (
    <div className={`flex ${wrap ? "min-w-0" : "h-[18px] min-w-full border-b border-line/35 last:border-b-0"} ${background} ${className}`}>
      <div className={`shrink-0 ${wrap ? "" : "sticky left-0 z-10 bg-canvas"}`}>
        <div className={`flex h-full ${wrap ? "" : background}`}>
          <span className="w-10 shrink-0 select-none border-r border-line/40 px-1.5 text-right text-[10.5px] text-subtle">
            {cell.lineNum ?? ""}
          </span>
          <span className={`w-4 shrink-0 select-none text-center ${cell.kind === "del" || cell.kind === "add" ? color : "text-subtle"}`}>
            {cell.kind === "del" ? "−" : cell.kind === "add" ? "+" : " "}
          </span>
        </div>
      </div>
      <span className={`flex-1 select-text pr-2 ${wrap ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"} ${color}`}>
        {cell.text}
      </span>
    </div>
  );
}

function SplitHunkPanes({ rows }: { rows: SplitDiffRow[] }) {
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const pending = useRef<{ left: number | null; right: number | null }>({ left: null, right: null });

  const syncScroll = (side: "left" | "right", source: HTMLDivElement) => {
    const expected = pending.current[side];
    pending.current[side] = null;
    if (expected !== null && expected === source.scrollLeft) return;
    const otherSide = side === "left" ? "right" : "left";
    const target = otherSide === "left" ? leftRef.current : rightRef.current;
    if (!target || target.scrollLeft === source.scrollLeft) return;
    const previous = target.scrollLeft;
    target.scrollLeft = source.scrollLeft;
    if (target.scrollLeft !== previous) pending.current[otherSide] = target.scrollLeft;
  };

  return (
    <div className="grid grid-cols-2 bg-canvas font-mono text-[11.5px] leading-[1.55]">
      <div className="min-w-0 border-r border-line/70">
        <div ref={leftRef} className="overflow-x-auto" onScroll={(event) => syncScroll("left", event.currentTarget)}>
          <div className="w-max min-w-full">
            {rows.map((row, index) => <SplitCell key={index} cell={row.left} wrap={false} />)}
          </div>
        </div>
      </div>
      <div ref={rightRef} className="min-w-0 overflow-x-auto" onScroll={(event) => syncScroll("right", event.currentTarget)}>
        <div className="w-max min-w-full">
          {rows.map((row, index) => <SplitCell key={index} cell={row.right} wrap={false} />)}
        </div>
      </div>
    </div>
  );
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

export function GitDiffViewer({
  cwd,
  repo,
  file,
  isWide,
  showBackButton,
  onBack,
  onOpenFullscreen,
  onAfterMutate,
  tabId,
  includedInCommit = true,
  onToggleIncludeInCommit,
}: GitDiffViewerProps) {
  const { insertTextIntoMainDraft, showToast, setReviewDiffMode, setReviewDiffWrap } = useApp.getState();

  const diffMode = useApp((state) => state.workspace.reviewDiffMode);
  const diffWrap = useApp((state) => state.workspace.reviewDiffWrap);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<GitFileDiff | null>(null);

  const formatted = useMemo(() => formatDisplayPath(file.path), [file.path]);

  // Reset inline discard confirmation whenever target changes.
  useEffect(() => {
    setConfirmDiscard(false);
  }, [cwd, repo.relPath, file.path, file.staged]);

  const isUntracked = file.status === "untracked";

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    bridge
      .gitFileDiff(cwd, repo.relPath, file.path, file.staged, isUntracked)
      .then((res) => {
        if (cancelled) return;
        setDiffData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDiffData(null);
        setError(formatError(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    cwd,
    repo.relPath,
    file.path,
    file.staged,
    file.status,
    file.additions,
    file.deletions,
    isUntracked,
  ]);

  const runDiscard = async () => {
    if (mutating) return;
    setMutating(true);
    try {
      const res = await bridge.gitFileAction(
        cwd,
        repo.relPath,
        "discard",
        file.path,
        isUntracked,
      );
      setConfirmDiscard(false);
      if (res.ok) {
        showToast(res.message, "info");
        onAfterMutate();
      } else {
        showToast(res.message, "error");
      }
    } catch (err) {
      setConfirmDiscard(false);
      showToast(formatError(err), "error");
    } finally {
      setMutating(false);
    }
  };

  const handleSendToMainChat = () => {
    const snippet = diffData?.rawSnippet ?? "";
    const promptBlock = [
      `请帮我审查以下改动（仓库 \`${repo.name}\` 分支 \`${repo.branch}\`）：`,
      `文件：\`${file.workspaceRelPath}\`${file.staged ? "（已暂存）" : "（工作区）"}`,
      snippet ? `\`\`\`diff\n${snippet}\n\`\`\`` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    insertTextIntoMainDraft(promptBlock, tabId);
    showToast("已填入主对话输入框", "info");
  };

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(file.workspaceRelPath);
      showToast(`已复制 ${file.workspaceRelPath}`, "info");
    } catch (err) {
      showToast(`复制失败：${formatError(err)}`, "error");
    }
  };

  const additions = diffData ? diffData.additions : file.additions;
  const deletions = diffData ? diffData.deletions : file.deletions;
  const statusPillLabel = file.staged
    ? "Staged"
    : file.status === "untracked"
      ? "Untracked"
      : "Working";
  const showSplit = isWide && diffMode === "split";

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* Sticky Header */}
      <div className="shrink-0 border-b border-line/80 bg-surface/50 px-3 py-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {showBackButton && onBack && (
              <button
                type="button"
                onClick={onBack}
                title="返回文件列表"
                aria-label="返回文件列表"
                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconArrowLeft size={14} />
              </button>
            )}

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  title={file.workspaceRelPath}
                  className="truncate font-mono text-[12.5px] font-semibold text-ink"
                >
                  {formatted.fileName}
                </span>
                <span
                  className={`shrink-0 rounded px-1.5 py-px font-mono text-[10px] font-medium ${
                    file.staged
                      ? "border border-ok/30 bg-ok/10 text-ok"
                      : file.status === "untracked"
                        ? "border border-blue/30 bg-blue-soft text-blue"
                        : "border border-line bg-surface-2 text-muted"
                  }`}
                >
                  {statusPillLabel}
                </span>
              </div>

              <div
                title={file.workspaceRelPath}
                className="mt-0.5 truncate font-mono text-[11px] text-subtle"
              >
                {repo.name}
                {formatted.compactDir ? ` · ${formatted.compactDir}` : ""}
              </div>
            </div>
          </div>

          {(additions !== null || deletions !== null) && (
            <div className="flex shrink-0 items-center gap-1.5 pt-0.5 font-mono text-[11.5px]">
              {additions !== null && additions > 0 && (
                <span className="text-ok">+{additions}</span>
              )}
              {deletions !== null && deletions > 0 && (
                <span className="text-danger">−{deletions}</span>
              )}
            </div>
          )}
        </div>

        {/* Action Toolbar */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {onToggleIncludeInCommit && (
              <button
                type="button"
                onClick={onToggleIncludeInCommit}
                aria-pressed={includedInCommit}
                className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition-colors ${
                  includedInCommit
                    ? "border-ok/35 bg-ok/10 text-ok hover:bg-ok/15"
                    : "border-line bg-surface-2 text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                {includedInCommit ? <IconCheckSquare size={12} /> : <IconSquare size={12} />}
                <span>{includedInCommit ? "已选入提交" : "加入本次提交"}</span>
              </button>
            )}

            {!file.staged && (
              confirmDiscard ? (
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => void runDiscard()}
                    className="inline-flex h-6 items-center rounded-md border border-danger/35 bg-danger/10 px-2 text-[11.5px] font-medium text-danger transition-colors hover:bg-danger/15"
                  >
                    确认还原
                  </button>
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => setConfirmDiscard(false)}
                    className="inline-flex h-6 items-center rounded-md px-2 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setConfirmDiscard(true)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-danger transition-colors hover:bg-danger/10"
                >
                  <IconUndo size={12} />
                  <span>还原</span>
                </button>
              )
            )}

            <button
              type="button"
              onClick={handleSendToMainChat}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-blue/30 bg-blue-soft px-2 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              <IconSparkles size={12} />
              <span>发给主对话</span>
            </button>

            <button
              type="button"
              onClick={() => void handleCopyPath()}
              title="复制工作区相对路径"
              aria-label="复制相对路径"
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconCopy size={12.5} />
            </button>

            {!isWide && onOpenFullscreen && (
              <button
                type="button"
                onClick={onOpenFullscreen}
                title="全屏对比"
                aria-label="全屏对比"
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconMaximize size={12} />
                <span>全屏对比</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-1">
            {isWide && (
              <div
                role="group"
                aria-label="Diff 视图模式"
                className="inline-flex h-6 items-center rounded-md border border-line bg-surface-2 p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("unified")}
                  aria-pressed={diffMode === "unified"}
                  className={`inline-flex h-full items-center gap-1 rounded-[4px] px-2 text-[11px] font-medium transition-colors ${
                    diffMode === "unified"
                      ? "bg-active text-ink"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <IconList size={11} />
                  <span>Unified</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("split")}
                  aria-pressed={diffMode === "split"}
                  className={`inline-flex h-full items-center gap-1 rounded-[4px] px-2 text-[11px] font-medium transition-colors ${
                    diffMode === "split"
                      ? "bg-active text-ink"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <IconColumns size={11} />
                  <span>并排</span>
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => setReviewDiffWrap(!diffWrap)}
              aria-pressed={diffWrap}
              title="自动换行"
              aria-label="自动换行"
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${diffWrap ? "bg-active text-ink" : "text-muted"}`}
            >
              <IconWrapText size={14} />
            </button>
          </div>
        </div>
      </div>

      {/* Diff Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {loading ? (
          <div className="flex h-32 items-center justify-center gap-2 text-[12.5px] text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>正在加载 Diff…</span>
          </div>
        ) : error ? (
          <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 p-3 text-[12.5px] text-danger">
            <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">读取 Diff 失败：{error}</span>
          </div>
        ) : diffData?.isBinary ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-[12.5px] text-muted">
            <IconFileDiff size={22} className="text-subtle" />
            <span>二进制文件，不支持文本 Diff 预览。</span>
          </div>
        ) : !diffData || diffData.hunks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-[12.5px] text-muted">
            <IconFileDiff size={22} className="text-subtle" />
            <span>当前状态下暂无文本差异（文件可能为空或仅权限变化）。</span>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {diffData.isTruncated && (
              <div className="rounded-lg border border-warn/35 bg-warn/10 px-3 py-1.5 text-[11.5px] text-warn">
                Diff 内容超过截断上限，仅展示前段内容。
              </div>
            )}

            {diffData.hunks.map((hunk, hunkIdx) => {
              const splitRows = showSplit ? buildSplitDiffRows(hunk) : null;

              return (
                <div
                  key={`${hunk.header}-${hunkIdx}`}
                  className="overflow-hidden rounded-[9px] border border-line bg-surface/40"
                >
                  <div className="flex items-center gap-2 border-b border-line/80 bg-surface px-2.5 py-1 font-mono text-[11px]">
                    <span className="shrink-0 text-blue">
                      @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
                    </span>
                    {hunk.sectionHeading && (
                      <span className="min-w-0 truncate text-subtle">{hunk.sectionHeading}</span>
                    )}
                  </div>

                  {showSplit && splitRows ? (
                    diffWrap ? (
                      <div className="bg-canvas font-mono text-[11.5px] leading-[1.55]">
                        {splitRows.map((row, rowIdx) => (
                          <div key={rowIdx} className="grid min-h-[18px] grid-cols-2 border-b border-line/35 last:border-b-0">
                            <SplitCell cell={row.left} wrap className="border-r border-line/70" />
                            <SplitCell cell={row.right} wrap />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <SplitHunkPanes rows={splitRows} />
                    )
                  ) : (
                    <div className={`${diffWrap ? "" : "overflow-x-auto"} bg-canvas font-mono text-[11.5px] leading-[1.55]`}>
                      <div className={diffWrap ? "min-w-0" : "min-w-full w-max"}>
                        {hunk.lines.map((line, lineIdx) => {
                          const rowBg =
                            line.type === "add"
                              ? "bg-ok/10"
                              : line.type === "del"
                                ? "bg-danger/10"
                                : "";
                          const sign = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
                          const signColor =
                            line.type === "add"
                              ? "text-ok"
                              : line.type === "del"
                                ? "text-danger"
                                : "text-subtle";
                          const textColor =
                            line.type === "add"
                              ? "text-ok"
                              : line.type === "del"
                                ? "text-danger"
                                : "text-ink";

                          return (
                            <div
                              key={`${hunkIdx}-u-${lineIdx}`}
                              className={`flex min-h-[18px] items-stretch ${rowBg}`}
                            >
                              <div className={`shrink-0 ${diffWrap ? "" : "sticky left-0 z-10 bg-canvas"}`}>
                                <div className={`flex h-full ${diffWrap ? "" : rowBg}`}>
                                  <span className="w-10 shrink-0 select-none border-r border-line/40 px-1.5 text-right text-[10.5px] text-subtle">
                                    {line.oldLine ?? ""}
                                  </span>
                                  <span className="w-10 shrink-0 select-none border-r border-line/40 px-1.5 text-right text-[10.5px] text-subtle">
                                    {line.newLine ?? ""}
                                  </span>
                                  <span className={`w-5 shrink-0 select-none text-center ${signColor}`}>
                                    {sign}
                                  </span>
                                </div>
                              </div>
                              <span className={`select-text pr-3 ${diffWrap ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"} ${textColor}`}>
                                {line.text}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
