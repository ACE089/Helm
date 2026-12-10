import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "./ime";
import { isAbortError, useApp, type TabState } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitFileDiff,
  GitFileStatus,
  RepoFileChange,
  RepoSummary,
  TreeDiffStatus,
  WorkspaceGitSnapshot,
} from "../bridge/types";
import {
  buildCommitMessagePrompt,
  DEFAULT_MAX_DIFF_FILES,
  DEFAULT_MAX_TOTAL_DIFF_CHARS,
  formatGitFileDiffSnippet,
  type CommitFileContext,
} from "../git/commit-message";
import { formatDisplayPath } from "../git/path-format";
import {
  attributeFileToTurns,
  getFileReadStatus,
  listSessionCheckpoints,
  normalizeReviewPath,
  resolveSessionKey,
  summarizeReadProgress,
  useReviewStore,
  type BaselineDiffFile,
  type BaselineDiffSummary,
  type Checkpoint,
  type FileReadStatus,
  type RestorePreview,
  type TurnAttribution,
  type TurnRecord,
  type UnifiedCheckpoint,
} from "../review/store";
import {
  extractChangedFiles,
  type ChangedFileSummary,
  type FileEditOperation,
} from "./ChangesDrawer";
import { GitDiffViewer } from "./GitDiffViewer";
import {
  FlatReviewFilesView,
  flattenSnapshotFiles,
  matchReviewFilePath,
  type FlatReviewEntry,
} from "./FlatReviewFilesView";
import { FileTypeBadge } from "./FileTypeBadge";
import { startColumnDrag } from "./column-drag";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconCircle,
  IconCloudDownload,
  IconCloudUpload,
  IconCopy,
  IconFileDiff,
  IconFlag,
  IconFolderTree,
  IconGitBranch,
  IconHistory,
  IconJumpToSource,
  IconList,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconX,
} from "./Icons";
import { highlightSimpleDiffLines } from "./syntax-highlight";

export interface ReviewPaneProps {
  tab: TabState;
  fullscreen: boolean;
  onRequestFullscreen?: () => void;
}

type LiveReviewScope = "session" | "all";

const EMPTY_TURNS: TurnRecord[] = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];

/** Per-tab memory of the user's last manually chosen Review scope (顺位 7). */
const tabLastScopeMemory = new Map<string, LiveReviewScope>();

interface SelectedTarget {
  repoRelPath: string;
  filePath: string;
  staged: boolean;
}

interface UnifiedRepoFile {
  path: string;
  file: RepoFileChange;
  hasStaged: boolean;
  additions: number | null;
  deletions: number | null;
  loadDiff?: () => Promise<GitFileDiff | null>;
  loadDiffKey?: string;
}

function treeStatusToGitStatus(status: TreeDiffStatus): GitFileStatus {
  switch (status) {
    case "added":
      return "added";
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    default:
      return "modified";
  }
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function makeFallbackRepo(cwd: string, repoRelPath: string): RepoSummary {
  const cleanRel = normalizeReviewPath(repoRelPath) || ".";
  const name =
    cleanRel === "."
      ? cwd.replace(/\/+$/, "").split("/").pop() || "workspace"
      : cleanRel.split("/").pop() || cleanRel;
  return {
    relPath: repoRelPath,
    name,
    absPath: cleanRel === "." ? cwd : `${cwd.replace(/\/+$/, "")}/${cleanRel}`,
    branch: "working-tree",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalChanged: 0,
    additions: 0,
    deletions: 0,
    error: null,
  };
}

const WIDE_BREAKPOINT = 680;
const SESSION_DIFF_PREVIEW_LINES = 80;

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

function statusLetter(status: GitFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
    default:
      return "M";
  }
}

function statusColorClass(status: GitFileStatus): string {
  switch (status) {
    case "added":
    case "untracked":
      return "text-ok";
    case "deleted":
    case "conflicted":
      return "text-danger";
    default:
      return "text-warn";
  }
}

function sumNullableCounts(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function mergeRepoFiles(repo: RepoSummary): UnifiedRepoFile[] {
  const byPath = new Map<string, UnifiedRepoFile>();

  for (const stagedFile of repo.staged) {
    byPath.set(stagedFile.path, {
      path: stagedFile.path,
      file: stagedFile,
      hasStaged: true,
      additions: stagedFile.additions,
      deletions: stagedFile.deletions,
    });
  }

  for (const unstagedFile of repo.unstaged) {
    const existing = byPath.get(unstagedFile.path);
    if (existing) {
      byPath.set(unstagedFile.path, {
        path: unstagedFile.path,
        file: unstagedFile,
        hasStaged: true,
        additions: sumNullableCounts(existing.additions, unstagedFile.additions),
        deletions: sumNullableCounts(existing.deletions, unstagedFile.deletions),
      });
    } else {
      byPath.set(unstagedFile.path, {
        path: unstagedFile.path,
        file: unstagedFile,
        hasStaged: false,
        additions: unstagedFile.additions,
        deletions: unstagedFile.deletions,
      });
    }
  }

  return [...byPath.values()];
}

function MasterCheckbox({
  checked,
  indeterminate,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      aria-label={label}
      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue"
    />
  );
}

function SessionOperationDiff({
  op,
  filePath,
  index,
  total,
}: {
  op: FileEditOperation;
  filePath: string;
  index: number;
  total: number;
}) {
  const [showAll, setShowAll] = useState(false);
  const truncated = !showAll && op.lines.length > SESSION_DIFF_PREVIEW_LINES;
  const visible = truncated ? op.lines.slice(0, SESSION_DIFF_PREVIEW_LINES) : op.lines;
  const isPending = op.status === "running" || op.status === "streaming";
  const highlighted = useMemo(
    () => highlightSimpleDiffLines(visible, filePath),
    [visible, filePath],
  );

  return (
    <div className={index > 0 ? "border-t border-line/70 pt-2" : ""}>
      {(total > 1 || op.toolName === "Write" || isPending) && (
        <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[11px] text-muted">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-ink/85">
              {op.toolName}
            </span>
            {total > 1 && <span>#{index + 1}</span>}
            {isPending && (
              <span className="inline-flex items-center gap-1 text-blue">
                <span className="spinner !h-2 !w-2 !border-blue !border-t-transparent" />
                <span>执行中</span>
              </span>
            )}
          </div>
          <span>
            <span className="text-ok">+{op.added}</span>{" "}
            <span className="text-danger">−{op.removed}</span>
          </span>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="font-mono text-[11.5px] text-subtle">
          {isPending ? "正在生成改动内容…" : "（无行级差异）"}
        </div>
      ) : (
        <pre className="hljs max-h-72 overflow-auto rounded-[8px] border border-line/70 bg-canvas p-2 font-mono text-[11.5px] leading-[1.6] select-text">
          {visible.map((line, lineIdx) => {
            const htmlLine = highlighted?.[lineIdx];
            return (
              <div
                key={lineIdx}
                className={`min-h-[18px] whitespace-pre px-1 ${
                  line.kind === "add" ? "bg-ok/10" : "bg-danger/10"
                }`}
              >
                <span className={`select-none ${line.kind === "add" ? "text-ok" : "text-danger"}`}>
                  {line.kind === "add" ? "+ " : "− "}
                </span>
                {htmlLine ? (
                  <span className="text-ink" dangerouslySetInnerHTML={{ __html: htmlLine }} />
                ) : (
                  <span className="text-ink">{line.text}</span>
                )}
              </div>
            );
          })}
        </pre>
      )}

      {truncated && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-1.5 font-mono text-[11px] text-muted transition-colors hover:text-ink"
        >
          显示全部（{op.lines.length} 行）
        </button>
      )}
    </div>
  );
}

function SessionChangesView({
  files,
  onJumpToFile,
  reveal,
}: {
  files: ChangedFileSummary[];
  onJumpToFile: (path: string) => void;
  reveal?: { path: string; seq: number } | null;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!reveal?.path) return;
    setExpanded((prev) => ({ ...prev, [reveal.path]: true }));
    requestAnimationFrame(() => {
      cardRefs.current[reveal.path]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }, [reveal]);

  const totals = useMemo(
    () =>
      files.reduce(
        (acc, file) => ({
          added: acc.added + file.added,
          removed: acc.removed + file.removed,
        }),
        { added: 0, removed: 0 },
      ),
    [files],
  );

  const isExpanded = (filePath: string, index: number) =>
    expanded[filePath] ?? (index === 0 && files.length <= 5);

  const toggleFile = (filePath: string, index: number) => {
    setExpanded((prev) => ({
      ...prev,
      [filePath]: !(prev[filePath] ?? (index === 0 && files.length <= 5)),
    }));
  };

  const allExpanded =
    files.length > 0 && files.every((file, index) => isExpanded(file.filePath, index));

  const toggleAll = () => {
    const next = !allExpanded;
    const map: Record<string, boolean> = {};
    for (const file of files) map[file.filePath] = next;
    setExpanded(map);
  };

  if (files.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <IconFileDiff size={22} className="text-subtle" />
        <p className="text-[13px] text-muted">本会话暂无文件改动</p>
        <p className="text-[11.5px] text-subtle">
          Edit、Write、MultiEdit 修改过的文件会汇总显示在这里
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5 text-[11.5px]">
        <span className="font-mono text-muted">
          {files.length} 个文件 ·{" "}
          <span className="text-ok">+{totals.added}</span>{" "}
          <span className="text-danger">−{totals.removed}</span>
        </span>
        {files.length > 1 && (
          <button
            type="button"
            onClick={toggleAll}
            className="rounded-md px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {allExpanded ? "全部折叠" : "全部展开"}
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        {files.map((file, index) => {
          const open = isExpanded(file.filePath, index);
          const formatted = formatDisplayPath(file.relPath);

          return (
            <div
              key={file.filePath}
              ref={(el) => {
                cardRefs.current[file.filePath] = el;
              }}
              className="rounded-[10px] border border-line bg-surface/50"
            >
              <div className="group/scard flex items-center gap-1 rounded-[10px] pr-1.5 transition-colors hover:bg-hover">
                <button
                  type="button"
                  onClick={() => toggleFile(file.filePath, index)}
                  title={file.filePath}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-[10px] px-2.5 py-2 text-left"
                >
                  <span className="shrink-0 text-muted">
                    {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                  </span>
                  <FileTypeBadge fileName={file.fileName} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-[12.5px] font-medium text-ink">
                        {formatted.fileName}
                      </span>
                      {file.operations.length > 1 && (
                        <span className="shrink-0 rounded bg-surface-2 px-1 py-px font-mono text-[10px] text-muted">
                          ×{file.operations.length}
                        </span>
                      )}
                      {file.pending && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-soft px-1.5 py-px text-[10px] font-medium text-blue">
                          <span className="spinner !h-2 !w-2 !border-blue !border-t-transparent" />
                          <span>修改中</span>
                        </span>
                      )}
                    </div>
                    {formatted.compactDir && (
                      <div
                        className="truncate font-mono text-[10.5px] text-subtle"
                        title={formatted.fullDir}
                      >
                        {formatted.compactDir}
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11.5px]">
                    <span className="text-ok">+{file.added}</span>{" "}
                    <span className="text-danger">−{file.removed}</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onJumpToFile(file.filePath);
                  }}
                  title="跳转到源文件"
                  aria-label={`跳转到 ${formatted.fileName}`}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover/scard:opacity-100 focus-visible:opacity-100"
                >
                  <IconJumpToSource size={13} />
                </button>
              </div>

              {open && (
                <div className="mx-2 mb-2 flex flex-col gap-2 rounded-[8px] border border-line/80 bg-surface-2 p-2">
                  {file.operations.map((op, opIdx) => (
                    <SessionOperationDiff
                      key={`${op.id}-${opIdx}`}
                      op={op}
                      filePath={file.filePath}
                      index={opIdx}
                      total={file.operations.length}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function checkpointKindLabel(kind: UnifiedCheckpoint["kind"]): {
  text: string;
  className: string;
} {
  switch (kind) {
    case "manual":
      return { text: "手动", className: "bg-blue-soft text-blue" };
    case "pre_restore":
      return { text: "恢复前备份", className: "bg-warn/12 text-warn" };
    case "session_start":
      return { text: "会话开始", className: "bg-surface-2 text-muted" };
    case "turn_start":
    default:
      return { text: "轮次自动", className: "bg-surface-2 text-muted" };
  }
}

function CheckpointsPopover({
  cwd,
  sessionKey,
  checkpoints,
  onClose,
  onRestored,
}: {
  cwd: string;
  sessionKey: string;
  checkpoints: UnifiedCheckpoint[];
  onClose: () => void;
  onRestored: () => void;
}) {
  const { showToast } = useApp.getState();
  const [labelDraft, setLabelDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<UnifiedCheckpoint | null>(null);
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [onlyAiFiles, setOnlyAiFiles] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (previewTarget) {
          setPreviewTarget(null);
          setPreview(null);
          setPreviewError(null);
        } else {
          onClose();
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, previewTarget]);

  const handleCreate = async () => {
    if (!cwd || creating) return;
    setCreating(true);
    try {
      const cp = await useReviewStore
        .getState()
        .createManualCheckpoint(cwd, sessionKey, labelDraft.trim() || undefined);
      if (cp) {
        setLabelDraft("");
        showToast(`已创建检查点「${cp.label}」`, "info");
      } else {
        showToast("当前目录无法创建检查点（未检测到 Git 仓库）", "warn");
      }
    } catch (err) {
      showToast(`创建检查点失败：${formatError(err)}`, "error");
    } finally {
      setCreating(false);
    }
  };

  const handleOpenPreview = async (cp: UnifiedCheckpoint) => {
    setPreviewTarget(cp);
    setPreview(null);
    setPreviewError(null);
    setOnlyAiFiles(false);
    setPreviewLoading(true);
    try {
      const res = await useReviewStore
        .getState()
        .previewRestoreCheckpoint(cwd, sessionKey, cp);
      setPreview(res);
    } catch (err) {
      setPreviewError(formatError(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!previewTarget || restoring) return;
    setRestoring(true);
    try {
      const filesToRestore =
        onlyAiFiles && preview && preview.aiTurnFiles.length > 0
          ? preview.aiTurnFiles.map((f) => f.workspaceRelPath)
          : null;
      const result = await useReviewStore
        .getState()
        .restoreCheckpoint(cwd, sessionKey, previewTarget, { files: filesToRestore });
      if (result.ok) {
        const count = result.restoredCount + result.removedCount;
        showToast(
          `已恢复 ${count} 个文件${result.preRestoreCheckpoint ? "，已自动保存恢复前备份" : ""}`,
          "info",
        );
        setPreviewTarget(null);
        setPreview(null);
        onRestored();
      } else {
        showToast(result.errorMessage || "恢复检查点失败", "error");
      }
    } catch (err) {
      showToast(`恢复失败：${formatError(err)}`, "error");
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="会话检查点"
      className="popover-panel absolute right-3 top-10 z-30 flex max-h-[72vh] w-[360px] max-w-[calc(100%-24px)] flex-col overflow-hidden"
    >
      {previewTarget ? (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPreviewTarget(null);
                  setPreview(null);
                  setPreviewError(null);
                }}
                aria-label="返回检查点列表"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconArrowLeft size={13} />
              </button>
              <div className="min-w-0">
                <div className="truncate text-[12.5px] font-medium text-ink">
                  恢复预览
                </div>
                <div className="truncate text-[11px] text-muted">
                  {previewTarget.label}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭检查点面板"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconX size={13} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
            {previewLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-muted">
                <span className="spinner !h-3.5 !w-3.5" />
                <span>正在计算恢复差异…</span>
              </div>
            ) : previewError ? (
              <div className="rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-[12px] text-danger">
                生成预览失败：{previewError}
              </div>
            ) : !preview || preview.allFiles.length === 0 ? (
              <div className="py-8 text-center text-[12px] text-muted">
                当前工作区与该检查点一致，无需恢复。
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {/* Section 1: Later AI turns */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-ink">
                    <span>后续 AI 修改的文件</span>
                    <span className="font-mono text-[11px] text-muted">
                      {preview.aiTurnFiles.length}
                    </span>
                  </div>
                  {preview.aiTurnFiles.length === 0 ? (
                    <div className="rounded-md bg-surface/60 px-2.5 py-1.5 text-[11px] text-subtle">
                      无后续 AI 轮次修改
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5 rounded-lg border border-line/70 bg-surface/40 p-1">
                      {preview.aiTurnFiles.map((file) => {
                        const fmt = formatDisplayPath(file.workspaceRelPath);
                        return (
                          <div
                            key={`ai-${file.repoRelPath}-${file.path}`}
                            title={file.workspaceRelPath}
                            className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11.5px]"
                          >
                            <span
                              className={`w-3 shrink-0 text-center font-mono text-[10.5px] font-semibold ${statusColorClass(
                                treeStatusToGitStatus(file.status),
                              )}`}
                            >
                              {statusLetter(treeStatusToGitStatus(file.status))}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] font-medium text-ink">
                              {fmt.fileName}
                            </span>
                            {fmt.compactDir && (
                              <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-subtle">
                                {fmt.compactDir}
                              </span>
                            )}
                            {!fmt.compactDir && <span className="min-w-0 flex-1" />}
                            {file.laterTurns.length > 0 && (
                              <span className="shrink-0 text-[10px] text-subtle">
                                第 {file.laterTurns[file.laterTurns.length - 1].turnIndex + 1} 轮
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Section 2: Outside turns (manual edits) */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-warn">
                    <span className="inline-flex items-center gap-1">
                      <IconAlertTriangle size={12} />
                      <span>轮次外修改（可能为手动编辑）</span>
                    </span>
                    <span className="font-mono text-[11px]">
                      {preview.outsideTurnFiles.length}
                    </span>
                  </div>
                  {preview.outsideTurnFiles.length === 0 ? (
                    <div className="rounded-md bg-surface/60 px-2.5 py-1.5 text-[11px] text-subtle">
                      未检测到轮次外手动修改
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5 rounded-lg border border-warn/30 bg-warn/8 p-1">
                      {preview.outsideTurnFiles.map((file) => {
                        const fmt = formatDisplayPath(file.workspaceRelPath);
                        return (
                          <div
                            key={`out-${file.repoRelPath}-${file.path}`}
                            title={file.workspaceRelPath}
                            className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11.5px]"
                          >
                            <span
                              className={`w-3 shrink-0 text-center font-mono text-[10.5px] font-semibold ${statusColorClass(
                                treeStatusToGitStatus(file.status),
                              )}`}
                            >
                              {statusLetter(treeStatusToGitStatus(file.status))}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] font-medium text-ink">
                              {fmt.fileName}
                            </span>
                            {fmt.compactDir && (
                              <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-subtle">
                                {fmt.compactDir}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {preview.outsideTurnFiles.length > 0 && preview.aiTurnFiles.length > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 rounded-md bg-surface/60 px-2 py-1.5 text-[11.5px] text-ink">
                    <input
                      type="checkbox"
                      checked={onlyAiFiles}
                      onChange={(e) => setOnlyAiFiles(e.target.checked)}
                      className="h-3.5 w-3.5 shrink-0 accent-blue"
                    />
                    <span>仅恢复后续 AI 修改（保留轮次外编辑）</span>
                  </label>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line/70 bg-surface/50 px-3 py-2">
            <span className="truncate text-[10.5px] text-subtle">
              恢复前将自动保存备份检查点
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={restoring}
                onClick={() => {
                  setPreviewTarget(null);
                  setPreview(null);
                }}
                className="inline-flex h-6 items-center rounded-md px-2 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                disabled={
                  restoring ||
                  previewLoading ||
                  !preview ||
                  preview.allFiles.length === 0
                }
                onClick={() => void handleConfirmRestore()}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-danger/35 bg-danger/10 px-2.5 text-[11.5px] font-medium text-danger transition-colors hover:bg-danger/15"
              >
                {restoring ? "恢复中…" : "确认恢复"}
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
              <IconHistory size={13.5} className="text-muted" />
              <span>会话检查点</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!cwd || creating}
                onClick={() => void handleCreate()}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                <IconPlus size={12} />
                <span>{creating ? "保存中…" : "新建检查点"}</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭检查点面板"
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconX size={13} />
              </button>
            </div>
          </div>

          <div className="shrink-0 border-b border-line/60 px-3 py-1.5">
            <input
              type="text"
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              placeholder="可选名称，回车立即保存检查点…"
              className="h-7 w-full rounded-md border border-line bg-canvas px-2 text-[11.5px] text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {checkpoints.length === 0 ? (
              <div className="px-3 py-6 text-center text-[12px] text-muted">
                暂无检查点。每轮对话开始会自动记录，也可随时手动创建。
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                {checkpoints.map((cp) => {
                  const badge = checkpointKindLabel(cp.kind);
                  const canDelete = cp.kind === "manual" || cp.kind === "pre_restore";
                  return (
                    <div
                      key={cp.id}
                      className="group/cp flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-hover"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded px-1 py-px text-[10px] font-medium ${badge.className}`}
                          >
                            {badge.text}
                          </span>
                          <span
                            title={cp.label}
                            className="min-w-0 truncate text-[12px] text-ink"
                          >
                            {cp.label}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[10.5px] text-subtle">
                          {formatClock(cp.createdAtMs)}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() =>
                              useReviewStore.getState().deleteCheckpoint(sessionKey, cp.id)
                            }
                            title="删除检查点"
                            aria-label={`删除 ${cp.label}`}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-active hover:text-danger group-hover/cp:opacity-100"
                          >
                            <IconTrash size={11.5} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleOpenPreview(cp)}
                          className="inline-flex h-6 items-center rounded-md px-2 text-[11.5px] font-medium text-muted transition-colors hover:bg-blue-soft hover:text-blue"
                        >
                          恢复
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function FileChangeRow({
  item,
  focused,
  diffOpen,
  checked,
  readStatus,
  latestTurn,
  readOnly,
  onClick,
  onOpenDiff,
  onJumpToFile,
  onToggleCheck,
  onToggleRead,
  onJumpToTurn,
}: {
  item: UnifiedRepoFile;
  focused: boolean;
  diffOpen: boolean;
  checked: boolean;
  readStatus: FileReadStatus;
  latestTurn?: TurnAttribution | null;
  readOnly?: boolean;
  onClick: () => void;
  onOpenDiff: () => void;
  onJumpToFile: () => void;
  onToggleCheck: () => void;
  onToggleRead: () => void;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  const { file, hasStaged, additions, deletions } = item;
  const formatted = useMemo(() => formatDisplayPath(file.path), [file.path]);
  const isDeleted = file.status === "deleted";
  const isRead = readStatus === "read";
  const isUpdated = readStatus === "stale_updated";
  const [copiedPath, setCopiedPath] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyPath = async () => {
    const targetPath = file.workspaceRelPath || file.path;
    try {
      await navigator.clipboard.writeText(targetPath);
      setCopiedPath(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedPath(false), 1400);
      useApp.getState().showToast(`已复制 ${targetPath}`, "info");
    } catch {
      useApp.getState().showToast("复制路径失败", "error");
    }
  };

  return (
    <div
      className={`group/frow flex items-center gap-1.5 rounded-md px-2 py-1 transition-all ${
        diffOpen
          ? "bg-blue-soft/75 text-ink"
          : focused
            ? "bg-active/65 text-ink"
            : "hover:bg-hover"
      } ${isRead && !diffOpen ? "opacity-60 hover:opacity-95" : ""}`}
    >
      {!readOnly && (
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggleCheck}
          onClick={(e) => e.stopPropagation()}
          aria-label={`选择提交 ${file.path}`}
          className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue"
        />
      )}

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggleRead();
        }}
        aria-pressed={isRead}
        title={
          isRead
            ? "已读（点击标为未读）"
            : isUpdated
              ? "文件已更新（点击标为已读）"
              : "标为已读"
        }
        aria-label={isRead ? `标 ${formatted.fileName} 为未读` : `标 ${formatted.fileName} 为已读`}
        className={`relative flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded transition-colors hover:bg-active ${
          isRead
            ? "text-ok"
            : isUpdated
              ? "text-warn"
              : "text-muted opacity-45 group-hover/frow:opacity-100 hover:text-ink"
        }`}
      >
        {isRead ? <IconCheckCircle size={12} /> : <IconCircle size={12} />}
        {isUpdated && (
          <span className="absolute right-0 top-0 h-1.5 w-1.5 rounded-full bg-warn" />
        )}
      </button>

      <button
        type="button"
        onClick={onClick}
        onDoubleClick={onOpenDiff}
        title={`${file.workspaceRelPath}（双击查看 Diff）`}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <span
          className={`w-3 shrink-0 text-center font-mono text-[11px] font-semibold ${statusColorClass(
            file.status,
          )}`}
        >
          {statusLetter(file.status)}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <span className="truncate font-mono text-[12px] font-medium text-ink">
              {formatted.fileName}
            </span>
            {hasStaged && (
              <span className="shrink-0 rounded border border-ok/30 bg-ok/10 px-1 py-px font-mono text-[9.5px] leading-none text-ok">
                已暂存
              </span>
            )}
            {isUpdated && (
              <span className="shrink-0 rounded bg-warn/12 px-1 py-px text-[9.5px] font-medium leading-none text-warn">
                已更新
              </span>
            )}
          </div>
          {formatted.compactDir && (
            <div
              className="truncate font-mono text-[10px] text-subtle"
              title={formatted.fullDir}
            >
              {formatted.compactDir}
            </div>
          )}
        </div>

        {(additions !== null || deletions !== null) && (
          <span className="shrink-0 font-mono text-[10.5px] group-hover/frow:hidden">
            {additions !== null && additions > 0 && (
              <span className="text-ok">+{additions}</span>
            )}
            {additions !== null &&
              additions > 0 &&
              deletions !== null &&
              deletions > 0 &&
              " "}
            {deletions !== null && deletions > 0 && (
              <span className="text-danger">−{deletions}</span>
            )}
          </span>
        )}
      </button>

      {latestTurn && onJumpToTurn && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onJumpToTurn(latestTurn);
          }}
          title={
            latestTurn.promptPreview
              ? `第 ${latestTurn.turnIndex + 1} 轮：${latestTurn.promptPreview}（点击跳回对话）`
              : `跳回第 ${latestTurn.turnIndex + 1} 轮`
          }
          className="inline-flex h-5 shrink-0 items-center rounded px-1 text-[10px] text-muted transition-colors hover:bg-blue-soft hover:text-blue group-hover/frow:hidden"
        >
          第 {latestTurn.turnIndex + 1} 轮
        </button>
      )}

      {/* Quick hover actions (borderless) */}
      <div className="hidden shrink-0 items-center gap-0.5 group-hover/frow:flex group-focus-within/frow:flex">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenDiff();
          }}
          title="查看 Diff（双击）"
          aria-label={`查看 ${formatted.fileName} Diff`}
          className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-active hover:text-ink"
        >
          <IconFileDiff size={12} />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void handleCopyPath();
          }}
          title={copiedPath ? "已复制路径" : "复制文件路径"}
          aria-label={`复制 ${formatted.fileName} 路径`}
          className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-active hover:text-ink"
        >
          {copiedPath ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={11.5} />}
        </button>
        {!isDeleted && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onJumpToFile();
            }}
            title="跳转到源文件"
            aria-label={`跳转到 ${formatted.fileName}`}
            className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-active hover:text-ink"
          >
            <IconJumpToSource size={12} />
          </button>
        )}
      </div>
    </div>
  );
}

export function ReviewPane({ tab, fullscreen, onRequestFullscreen }: ReviewPaneProps) {
  const guard = useApp((s) => s.guard);
  const reviewListWidth = useApp((s) => s.workspace.reviewListWidth);
  const reviewViewMode = useApp((s) => s.settings.reviewViewMode);
  const reviewRevealRequest = useApp((s) => s.rightPanels[tab.id]?.reviewRevealRequest ?? null);
  const canLaunch = Boolean(guard?.canLaunch);
  const {
    showToast,
    generateCommitMessage,
    setReviewListWidth,
    openFileInWorkbench,
    jumpToChatTurn,
    updateSettings,
  } = useApp.getState();

  const sessionKey = resolveSessionKey(tab);
  const sessionTurns = useReviewStore((s) => s.turnsBySession[sessionKey]) ?? EMPTY_TURNS;
  const explicitCheckpoints =
    useReviewStore((s) => s.checkpointsBySession[sessionKey]) ?? EMPTY_CHECKPOINTS;
  const readEntriesMap = useReviewStore((s) => s.readProgressBySession[sessionKey]);
  const lastReviewed = useReviewStore((s) => s.lastReviewedBySession[sessionKey] ?? null);
  const allCheckpoints = useMemo(
    () => listSessionCheckpoints(explicitCheckpoints, sessionTurns),
    [explicitCheckpoints, sessionTurns],
  );

  // Unified scope state (顺位 7 + 顺位 11 + 顺位 1):
  // - `activeTurnKey !== null` -> read-only historical turn snapshot ("第 N 轮")
  // - `activeTurnKey === null` -> live scope ("session" = 本会话, "all" = 全部改动)
  const [liveScope, setLiveScope] = useState<LiveReviewScope>(
    () => tabLastScopeMemory.get(tab.id) ?? "all",
  );
  const userChoseScopeRef = useRef(tabLastScopeMemory.has(tab.id));
  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(null);
  const [turnMenuOpen, setTurnMenuOpen] = useState(false);
  const turnMenuRef = useRef<HTMLDivElement>(null);

  const [sinceLastReview, setSinceLastReview] = useState(false);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [aiOnlySummary, setAiOnlySummary] = useState<BaselineDiffSummary | null>(null);
  const [aiOnlyResolved, setAiOnlyResolved] = useState(false);
  const [sinceReviewSummary, setSinceReviewSummary] = useState<BaselineDiffSummary | null>(null);
  const [baselineLoading, setBaselineLoading] = useState(false);
  const [baselineRefreshSeq, setBaselineRefreshSeq] = useState(0);
  const [markingBaseline, setMarkingBaseline] = useState(false);
  const [justMarkedBaseline, setJustMarkedBaseline] = useState(false);
  const markTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [flatReveal, setFlatReveal] = useState<{ key: string; seq: number } | null>(null);
  const [sessionReveal, setSessionReveal] = useState<{ path: string; seq: number } | null>(null);
  const lastHandledRevealSeqRef = useRef(0);
  const [panelWidth, setPanelWidth] = useState(0);
  const [dragListWidth, setDragListWidth] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const [snapshot, setSnapshot] = useState<WorkspaceGitSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [onlyChangedRepos, setOnlyChangedRepos] = useState(false);
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({});
  const [uncheckedByRepo, setUncheckedByRepo] = useState<
    Record<string, Record<string, boolean>>
  >({});

  const [focused, setFocused] = useState<SelectedTarget | null>(null);
  const [selected, setSelected] = useState<SelectedTarget | null>(null);

  const [commitDrafts, setCommitDrafts] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<{
    repo: string;
    kind: "pull" | "push" | "commit" | "commit_push";
  } | null>(null);
  const busyRepo = busyAction?.repo ?? null;
  const [generatingRepos, setGeneratingRepos] = useState<Record<string, boolean>>({});

  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const activeCwdRef = useRef(tab.cwd);
  activeCwdRef.current = tab.cwd;
  const genControllersRef = useRef<Map<string, AbortController>>(new Map());
  const genSeqRef = useRef<Map<string, number>>(new Map());
  const commitTextareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  useEffect(() => {
    return () => {
      if (markTimerRef.current) clearTimeout(markTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!turnMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (turnMenuRef.current && !turnMenuRef.current.contains(event.target as Node)) {
        setTurnMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTurnMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [turnMenuOpen]);

  const activeTurn = useMemo(
    () => (activeTurnKey ? sessionTurns.find((t) => t.key === activeTurnKey) ?? null : null),
    [activeTurnKey, sessionTurns],
  );
  const isHistoricalTurn = activeTurn !== null;
  const effectiveSinceLastReview = !isHistoricalTurn && sinceLastReview;
  const isCustomFilterView =
    isHistoricalTurn || effectiveSinceLastReview || liveScope === "session";

  const handleSelectLiveScope = useCallback(
    (next: LiveReviewScope) => {
      userChoseScopeRef.current = true;
      tabLastScopeMemory.set(tab.id, next);
      setActiveTurnKey(null);
      setTurnMenuOpen(false);
      setLiveScope(next);
      setSelected(null);
    },
    [tab.id],
  );

  const handleExitHistoricalTurn = useCallback(() => {
    setActiveTurnKey(null);
    setTurnMenuOpen(false);
    setSelected(null);
  }, []);

  const cancelCommitMessageGen = useCallback(
    (repoRelPath: string, notifyUser = false) => {
      const existing = genControllersRef.current.get(repoRelPath);
      if (!existing) return;
      genSeqRef.current.set(repoRelPath, (genSeqRef.current.get(repoRelPath) ?? 0) + 1);
      genControllersRef.current.delete(repoRelPath);
      existing.abort();
      setGeneratingRepos((prev) => {
        if (!prev[repoRelPath]) return prev;
        const next = { ...prev };
        delete next[repoRelPath];
        return next;
      });
      if (notifyUser) {
        showToast("已取消生成提交信息", "info");
      }
    },
    [showToast],
  );

  const cancelAllCommitMessageGens = useCallback(() => {
    for (const [repoRelPath, controller] of genControllersRef.current.entries()) {
      genSeqRef.current.set(repoRelPath, (genSeqRef.current.get(repoRelPath) ?? 0) + 1);
      controller.abort();
    }
    genControllersRef.current.clear();
    setGeneratingRepos({});
  }, []);

  const sessionFiles = useMemo(
    () => extractChangedFiles(tab.chat.items, tab.cwd),
    [tab.chat.items, tab.cwd],
  );

  const handleJumpToTurn = useCallback(
    (attrib: TurnAttribution) => {
      void jumpToChatTurn({
        sessionKey: attrib.sessionKey,
        turnIndex: attrib.turnIndex,
        userItemId: attrib.userItemId,
        tabId: tab.id,
      });
    },
    [jumpToChatTurn, tab.id],
  );

  // Handle incoming reveal requests with 顺位 7 entry-point intent inference:
  // - `ChatChangesCard` (`source: "turn"` / `turnKey`) -> strict `第 N 轮` snapshot
  // - Launcher / Git entry (`source: "launcher"` / `scopeHint: "all"`) -> `全部改动`
  // - Header workbench button (`source: "header"`) -> restore tab's remembered scope (or smart default)
  useEffect(() => {
    if (!reviewRevealRequest) return;
    if (reviewRevealRequest.seq <= lastHandledRevealSeqRef.current) return;

    // 1. Historical turn reveal (顺位 1 + 顺位 7 Q1 Option B)
    if (reviewRevealRequest.turnKey) {
      const turn = useReviewStore
        .getState()
        .getTurnByKey(sessionKey, reviewRevealRequest.turnKey);
      if (turn) {
        lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
        setActiveTurnKey(turn.key);
        setTurnMenuOpen(false);

        let targetFile = turn.files[0] ?? null;
        if (reviewRevealRequest.filePath && turn.files.length > 0) {
          const matchedKey = matchReviewFilePath(
            reviewRevealRequest.filePath,
            turn.files.map((tf) => ({
              key: `${tf.repoRelPath}::${tf.path}`,
              paths: [tf.workspaceRelPath, tf.path],
            })),
          );
          if (matchedKey) {
            targetFile =
              turn.files.find((tf) => `${tf.repoRelPath}::${tf.path}` === matchedKey) ??
              targetFile;
          }
        }

        if (targetFile) {
          const flatKey = `${targetFile.repoRelPath}::${targetFile.path}`;
          if (reviewViewMode === "files") {
            setFlatReveal({ key: flatKey, seq: reviewRevealRequest.seq });
          } else {
            const target: SelectedTarget = {
              repoRelPath: targetFile.repoRelPath,
              filePath: targetFile.path,
              staged: false,
            };
            setFocused(target);
            setSelected(target);
          }
        } else {
          setSelected(null);
          setFocused(null);
        }
        return;
      }
    }

    // 2. Entry without filePath (Launcher / Header button / scope hint)
    if (!reviewRevealRequest.filePath) {
      lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
      setActiveTurnKey(null);
      setTurnMenuOpen(false);
      if (reviewRevealRequest.source === "launcher" || reviewRevealRequest.scopeHint === "all") {
        userChoseScopeRef.current = true;
        setLiveScope("all");
      } else if (reviewRevealRequest.scopeHint === "session" || reviewRevealRequest.source === "turn") {
        userChoseScopeRef.current = true;
        setLiveScope("session");
      } else if (reviewRevealRequest.source === "header") {
        const remembered = tabLastScopeMemory.get(tab.id);
        if (remembered) {
          userChoseScopeRef.current = true;
          setLiveScope(remembered);
        } else {
          userChoseScopeRef.current = false;
        }
      }
      return;
    }

    // 3. Specific file reveal without a captured turnKey (legacy card or direct file jump)
    const flatEntries = flattenSnapshotFiles(snapshot);
    const matchedKey = matchReviewFilePath(
      reviewRevealRequest.filePath,
      flatEntries.map((entry) => ({
        key: entry.key,
        paths: [
          entry.file.workspaceRelPath,
          entry.file.path,
          entry.repo.relPath && entry.repo.relPath !== "."
            ? `${entry.repo.relPath}/${entry.file.path}`
            : entry.file.path,
        ],
      })),
    );

    if (matchedKey) {
      const entry = flatEntries.find((item) => item.key === matchedKey);
      lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
      setActiveTurnKey(null);
      setSinceLastReview(false);
      userChoseScopeRef.current = true;
      setLiveScope(reviewRevealRequest.scopeHint === "session" ? "session" : "all");
      if (entry) {
        if (reviewViewMode === "files") {
          setFlatReveal({ key: matchedKey, seq: reviewRevealRequest.seq });
        } else {
          setCollapsedRepos((prev) =>
            prev[entry.repo.relPath] ? { ...prev, [entry.repo.relPath]: false } : prev,
          );
          const target = {
            repoRelPath: entry.repo.relPath,
            filePath: entry.file.path,
            staged: entry.file.staged,
          };
          setFocused(target);
          setSelected(target);
        }
      }
      return;
    }

    if (snapshot === null || refreshing) return;

    const matchedSession = matchReviewFilePath(
      reviewRevealRequest.filePath,
      sessionFiles.map((file) => ({
        key: file.filePath,
        paths: [file.filePath, file.relPath],
      })),
    );
    lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
    setActiveTurnKey(null);
    if (matchedSession) {
      userChoseScopeRef.current = true;
      setLiveScope("session");
      setSessionReveal({ path: matchedSession, seq: reviewRevealRequest.seq });
    }
  }, [reviewRevealRequest, snapshot, refreshing, sessionFiles, reviewViewMode, sessionKey, tab.id]);

  // Measure pane width for responsive split vs stacked view.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;

    const update = (width: number) => {
      const next = Math.round(width);
      if (next > 0) setPanelWidth(next);
    };

    update(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        update(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isWide = panelWidth >= WIDE_BREAKPOINT;
  const listWidth = Math.min(dragListWidth ?? reviewListWidth, Math.max(220, panelWidth - 360));

  const refreshGit = useCallback(async () => {
    const targetCwd = activeCwdRef.current;
    if (!targetCwd) {
      setSnapshot(null);
      setSnapshotError(null);
      return;
    }
    if (inFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }

    inFlightRef.current = true;
    setRefreshing(true);
    try {
      const data = await bridge.gitWorkspaceSnapshot(targetCwd);
      if (activeCwdRef.current === targetCwd) {
        setSnapshot(data);
        setSnapshotError(null);
      }
    } catch (err) {
      if (activeCwdRef.current === targetCwd) {
        setSnapshotError(formatError(err));
      }
    } finally {
      inFlightRef.current = false;
      setRefreshing(false);
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        void refreshGit();
      }
    }
  }, []);

  // Refresh on mount / tab.cwd change and cancel any stale commit-message generation.
  // Only reset selection / historical turn state when switching tabs or cwds (not on initial mount,
  // so an incoming `reviewRevealRequest` with `turnKey` / `filePath` is preserved).
  const prevTabScopeRef = useRef(`${tab.id}::${tab.cwd}`);
  useEffect(() => {
    const scopeKey = `${tab.id}::${tab.cwd}`;
    if (prevTabScopeRef.current !== scopeKey) {
      prevTabScopeRef.current = scopeKey;
      cancelAllCommitMessageGens();
      setFocused(null);
      setSelected(null);
      setActiveTurnKey(null);
      setTurnMenuOpen(false);
      setCheckpointsOpen(false);
      setUncheckedByRepo({});
      const remembered = tabLastScopeMemory.get(tab.id);
      if (remembered) {
        userChoseScopeRef.current = true;
        setLiveScope(remembered);
      } else {
        userChoseScopeRef.current = false;
        setLiveScope("all");
      }
    }
    void refreshGit();
  }, [tab.cwd, tab.id, refreshGit, cancelAllCommitMessageGens]);

  const refreshAll = useCallback(() => {
    void refreshGit();
    setBaselineRefreshSeq((v) => v + 1);
  }, [refreshGit]);

  // Always compute session AI-only baseline diff in background (so `本会话 N` live count stays accurate),
  // plus since-last-review delta when toggled on (顺位 7, 9, 11).
  useEffect(() => {
    if (!tab.cwd) {
      setAiOnlySummary(null);
      setAiOnlyResolved(true);
      setSinceReviewSummary(null);
      return;
    }

    let cancelled = false;
    const needsVisibleLoading =
      !isHistoricalTurn && (liveScope === "session" || effectiveSinceLastReview);
    if (needsVisibleLoading) setBaselineLoading(true);

    const tasks: Promise<void>[] = [
      useReviewStore
        .getState()
        .computeAiOnlyDiff(tab.cwd, sessionKey)
        .then((res) => {
          if (!cancelled) {
            setAiOnlySummary(res);
            setAiOnlyResolved(true);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setAiOnlySummary(null);
            setAiOnlyResolved(true);
          }
        }),
    ];

    if (effectiveSinceLastReview) {
      tasks.push(
        useReviewStore
          .getState()
          .computeSinceLastReview(tab.cwd, sessionKey)
          .then((res) => {
            if (!cancelled) setSinceReviewSummary(res);
          })
          .catch(() => {
            if (!cancelled) setSinceReviewSummary(null);
          }),
      );
    }

    void Promise.all(tasks).finally(() => {
      if (!cancelled) setBaselineLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    isHistoricalTurn,
    tab.cwd,
    sessionKey,
    liveScope,
    effectiveSinceLastReview,
    snapshot,
    sessionTurns,
    explicitCheckpoints,
    lastReviewed,
    baselineRefreshSeq,
  ]);

  const handleMarkReviewedBaseline = useCallback(async () => {
    if (!tab.cwd || markingBaseline) return;
    setMarkingBaseline(true);
    try {
      const snap = await useReviewStore
        .getState()
        .markReviewCheckpointNow(tab.cwd, sessionKey);
      if (snap) {
        setJustMarkedBaseline(true);
        if (markTimerRef.current) clearTimeout(markTimerRef.current);
        markTimerRef.current = setTimeout(() => setJustMarkedBaseline(false), 1800);
        setBaselineRefreshSeq((v) => v + 1);
        showToast("已标记当前状态为审查基线", "info");
      } else {
        showToast("当前目录未检测到 Git 仓库，无法标记审查基线", "warn");
      }
    } catch (err) {
      showToast(`标记基线失败：${formatError(err)}`, "error");
    } finally {
      setMarkingBaseline(false);
    }
  }, [tab.cwd, sessionKey, markingBaseline, showToast]);

  // Ensure in-flight ephemeral commit-message sessions are torn down on unmount.
  useEffect(() => () => cancelAllCommitMessageGens(), [cancelAllCommitMessageGens]);

  // Refresh when chat status transitions out of running/starting or a turn ends.
  const prevStatusRef = useRef(tab.chat.status);
  const turnEndCount = useMemo(
    () => tab.chat.items.filter((item) => item.kind === "turn_end").length,
    [tab.chat.items],
  );
  const prevTurnEndRef = useRef(turnEndCount);

  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    const prevTurnEnd = prevTurnEndRef.current;
    prevStatusRef.current = tab.chat.status;
    prevTurnEndRef.current = turnEndCount;

    const wasRunning = prevStatus === "running" || prevStatus === "starting";
    const isNowIdle = tab.chat.status !== "running" && tab.chat.status !== "starting";

    if ((wasRunning && isNowIdle) || turnEndCount > prevTurnEnd) {
      void refreshGit();
    }
  }, [tab.chat.status, turnEndCount, refreshGit]);

  // Refresh on window focus.
  useEffect(() => {
    const onFocus = () => {
      void refreshGit();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshGit]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const liveHashByKey = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const repo of snapshot?.repos ?? []) {
      for (const f of [...repo.staged, ...repo.unstaged]) {
        if (f.worktreeHash !== undefined) {
          map.set(`${repo.relPath}::${f.path}`, f.worktreeHash ?? null);
        }
      }
    }
    return map;
  }, [snapshot]);

  const snapshotRepoByRel = useMemo(() => {
    const map = new Map<string, RepoSummary>();
    for (const repo of snapshot?.repos ?? []) {
      map.set(normalizeReviewPath(repo.relPath) || ".", repo);
    }
    return map;
  }, [snapshot]);

  // Compute session-scoped Git files (real baseline diff first, else match snapshot files by session paths)
  const sessionFallbackSnapshotGroups = useMemo<{ repo: RepoSummary; allFiles: UnifiedRepoFile[] }[]>(() => {
    if (aiOnlySummary !== null || !snapshot || snapshot.repos.length === 0) return [];
    const candidatePaths: string[] = [];
    for (const turn of sessionTurns) {
      for (const f of turn.files) candidatePaths.push(f.workspaceRelPath || f.path);
    }
    for (const sf of sessionFiles) {
      candidatePaths.push(sf.relPath || sf.filePath);
    }
    if (candidatePaths.length === 0) return [];

    const flatAll = flattenSnapshotFiles(snapshot);
    const candidates = flatAll.map((entry) => ({
      key: entry.key,
      paths: [
        entry.file.workspaceRelPath,
        entry.file.path,
        entry.repo.relPath && entry.repo.relPath !== "."
          ? `${entry.repo.relPath}/${entry.file.path}`
          : entry.file.path,
      ],
    }));

    const matchedKeys = new Set<string>();
    for (const target of candidatePaths) {
      const hit = matchReviewFilePath(target, candidates);
      if (hit) matchedKeys.add(hit);
    }
    if (matchedKeys.size === 0) return [];

    const out: { repo: RepoSummary; allFiles: UnifiedRepoFile[] }[] = [];
    for (const repo of snapshot.repos) {
      const merged = mergeRepoFiles(repo).filter((item) =>
        matchedKeys.has(`${repo.relPath}::${item.path}`),
      );
      if (merged.length > 0) {
        out.push({ repo, allFiles: merged });
      }
    }
    return out;
  }, [aiOnlySummary, snapshot, sessionTurns, sessionFiles]);

  // Live counts & set comparison between `本会话` and `全部改动` (顺位 7 clean-workspace noise reduction)
  const allScopeCount = snapshot?.totalChangedFiles ?? 0;

  const sessionScopePathSet = useMemo(() => {
    const set = new Set<string>();
    if (aiOnlySummary !== null) {
      for (const f of aiOnlySummary.files) {
        set.add(normalizeReviewPath(f.workspaceRelPath));
      }
      return set;
    }
    for (const { allFiles } of sessionFallbackSnapshotGroups) {
      for (const item of allFiles) {
        set.add(normalizeReviewPath(item.file.workspaceRelPath || item.file.path));
      }
    }
    return set;
  }, [aiOnlySummary, sessionFallbackSnapshotGroups]);

  const allScopePathSet = useMemo(() => {
    const set = new Set<string>();
    for (const repo of snapshot?.repos ?? []) {
      for (const item of mergeRepoFiles(repo)) {
        set.add(normalizeReviewPath(item.file.workspaceRelPath || item.file.path));
      }
    }
    return set;
  }, [snapshot]);

  const useNonGitSessionFallback =
    !isHistoricalTurn &&
    !effectiveSinceLastReview &&
    liveScope === "session" &&
    aiOnlySummary === null &&
    sessionFallbackSnapshotGroups.length === 0 &&
    (!snapshot || snapshot.repos.length === 0) &&
    sessionFiles.length > 0;

  const sessionScopeCount = useMemo(() => {
    if (aiOnlySummary !== null) return aiOnlySummary.files.length;
    if (sessionFallbackSnapshotGroups.length > 0) {
      return sessionFallbackSnapshotGroups.reduce((sum, g) => sum + g.allFiles.length, 0);
    }
    if (!snapshot || snapshot.repos.length === 0) return sessionFiles.length;
    return 0;
  }, [aiOnlySummary, sessionFallbackSnapshotGroups, snapshot, sessionFiles.length]);

  const otherWorkspaceDirtyCount = useMemo(() => {
    if (allScopePathSet.size === 0) return 0;
    let outside = 0;
    for (const p of allScopePathSet) {
      if (!sessionScopePathSet.has(p)) outside += 1;
    }
    return outside;
  }, [allScopePathSet, sessionScopePathSet]);

  const scopesMatchIdentically =
    allScopePathSet.size === sessionScopePathSet.size && otherWorkspaceDirtyCount === 0;

  // Smart first-open scope selection when opened via header/default without prior tab memory (顺位 7):
  // Default to `本会话` when session has recorded changes, else `全部改动` when workspace has dirty files.
  useEffect(() => {
    if (userChoseScopeRef.current || activeTurnKey !== null) return;
    if (!snapshot && !aiOnlyResolved) return;
    if (sessionScopeCount > 0) {
      setLiveScope("session");
    } else if (allScopeCount > 0) {
      setLiveScope("all");
    }
  }, [snapshot, aiOnlyResolved, sessionScopeCount, allScopeCount, activeTurnKey]);

  // Build unified repo groups for the active view (historical turn, since-last-review, session, or all Git).
  const rawRepoGroups = useMemo<{ repo: RepoSummary; allFiles: UnifiedRepoFile[] }[]>(() => {
    const resolveRepo = (repoRelPath: string) =>
      snapshotRepoByRel.get(normalizeReviewPath(repoRelPath) || ".") ??
      makeFallbackRepo(tab.cwd, repoRelPath);

    if (activeTurn) {
      const byRepo = new Map<string, { repo: RepoSummary; allFiles: UnifiedRepoFile[] }>();
      for (const tf of activeTurn.files) {
        const key = normalizeReviewPath(tf.repoRelPath) || ".";
        let group = byRepo.get(key);
        if (!group) {
          group = { repo: resolveRepo(tf.repoRelPath), allFiles: [] };
          byRepo.set(key, group);
        }
        const fileChange: RepoFileChange = {
          path: tf.path,
          oldPath: tf.oldPath,
          workspaceRelPath: tf.workspaceRelPath,
          status: treeStatusToGitStatus(tf.status),
          staged: false,
          additions: tf.additions,
          deletions: tf.deletions,
          worktreeHash: liveHashByKey.get(`${tf.repoRelPath}::${tf.path}`) ?? null,
        };
        group.allFiles.push({
          path: tf.path,
          file: fileChange,
          hasStaged: false,
          additions: tf.additions,
          deletions: tf.deletions,
          loadDiff: () => useReviewStore.getState().loadTurnFileDiff(activeTurn, tf),
          loadDiffKey: `turn::${activeTurn.key}::${tf.repoRelPath}::${tf.path}`,
        });
      }
      return [...byRepo.values()];
    }

    if (effectiveSinceLastReview) {
      if (!lastReviewed) return [];
      const base = sinceReviewSummary?.files ?? [];
      const sourceFiles: BaselineDiffFile[] =
        liveScope === "session"
          ? base.filter((f) => {
              const norm = normalizeReviewPath(f.workspaceRelPath);
              if (sessionScopePathSet.has(norm)) return true;
              return sessionTurns.some((t) =>
                t.files.some((tf) => normalizeReviewPath(tf.workspaceRelPath) === norm),
              );
            })
          : base;

      const byRepo = new Map<string, { repo: RepoSummary; allFiles: UnifiedRepoFile[] }>();
      for (const bf of sourceFiles) {
        const key = normalizeReviewPath(bf.repoRelPath) || ".";
        let group = byRepo.get(key);
        if (!group) {
          group = { repo: resolveRepo(bf.repoRelPath), allFiles: [] };
          byRepo.set(key, group);
        }
        const fileChange: RepoFileChange = {
          path: bf.path,
          oldPath: bf.oldPath,
          workspaceRelPath: bf.workspaceRelPath,
          status: treeStatusToGitStatus(bf.status),
          staged: false,
          additions: bf.additions,
          deletions: bf.deletions,
          worktreeHash: liveHashByKey.get(`${bf.repoRelPath}::${bf.path}`) ?? null,
        };
        group.allFiles.push({
          path: bf.path,
          file: fileChange,
          hasStaged: false,
          additions: bf.additions,
          deletions: bf.deletions,
          loadDiff: () => useReviewStore.getState().loadBaselineFileDiff(tab.cwd, bf),
          loadDiffKey: `base::${bf.baseTree}::${bf.targetTree}::${bf.repoRelPath}::${bf.path}`,
        });
      }
      return [...byRepo.values()];
    }

    if (liveScope === "session") {
      if (aiOnlySummary !== null) {
        const byRepo = new Map<string, { repo: RepoSummary; allFiles: UnifiedRepoFile[] }>();
        for (const bf of aiOnlySummary.files) {
          const key = normalizeReviewPath(bf.repoRelPath) || ".";
          let group = byRepo.get(key);
          if (!group) {
            group = { repo: resolveRepo(bf.repoRelPath), allFiles: [] };
            byRepo.set(key, group);
          }
          const fileChange: RepoFileChange = {
            path: bf.path,
            oldPath: bf.oldPath,
            workspaceRelPath: bf.workspaceRelPath,
            status: treeStatusToGitStatus(bf.status),
            staged: false,
            additions: bf.additions,
            deletions: bf.deletions,
            worktreeHash: liveHashByKey.get(`${bf.repoRelPath}::${bf.path}`) ?? null,
          };
          group.allFiles.push({
            path: bf.path,
            file: fileChange,
            hasStaged: false,
            additions: bf.additions,
            deletions: bf.deletions,
            loadDiff: () => useReviewStore.getState().loadBaselineFileDiff(tab.cwd, bf),
            loadDiffKey: `base::${bf.baseTree}::${bf.targetTree}::${bf.repoRelPath}::${bf.path}`,
          });
        }
        return [...byRepo.values()];
      }
      return sessionFallbackSnapshotGroups;
    }

    const repos = snapshot?.repos ?? [];
    return repos
      .filter((repo) => (!onlyChangedRepos ? true : repo.totalChanged > 0))
      .map((repo) => ({ repo, allFiles: mergeRepoFiles(repo) }));
  }, [
    activeTurn,
    effectiveSinceLastReview,
    liveScope,
    lastReviewed,
    sinceReviewSummary,
    aiOnlySummary,
    sessionFallbackSnapshotGroups,
    sessionScopePathSet,
    sessionTurns,
    snapshot,
    onlyChangedRepos,
    snapshotRepoByRel,
    liveHashByKey,
    tab.cwd,
  ]);

  const repoEntries = useMemo(() => {
    return rawRepoGroups
      .map(({ repo, allFiles }) => {
        if (!normalizedQuery) {
          return { repo, allFiles, visibleFiles: allFiles };
        }
        const repoMatches =
          repo.name.toLowerCase().includes(normalizedQuery) ||
          repo.branch.toLowerCase().includes(normalizedQuery);
        const visibleFiles = repoMatches
          ? allFiles
          : allFiles.filter((item) => item.path.toLowerCase().includes(normalizedQuery));
        return { repo, allFiles, visibleFiles };
      })
      .filter(({ repo, visibleFiles }) => {
        if (!normalizedQuery) return true;
        return (
          repo.name.toLowerCase().includes(normalizedQuery) ||
          repo.branch.toLowerCase().includes(normalizedQuery) ||
          visibleFiles.length > 0
        );
      });
  }, [rawRepoGroups, normalizedQuery]);

  const activeFlatEntries = useMemo<FlatReviewEntry[] | null>(() => {
    if (!isCustomFilterView) return null;
    const out: FlatReviewEntry[] = [];
    for (const { repo, allFiles } of rawRepoGroups) {
      for (const item of allFiles) {
        const displayFull =
          item.file.workspaceRelPath ||
          (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${item.path}` : item.path);
        const formatted = formatDisplayPath(displayFull);
        out.push({
          key: `${repo.relPath}::${item.path}`,
          repo,
          file: item.file,
          fileName: formatted.fileName,
          dirPath: formatted.compactDir,
          additions: item.additions ?? 0,
          deletions: item.deletions ?? 0,
          loadDiff: item.loadDiff,
          loadDiffKey: item.loadDiffKey,
        });
      }
    }
    return out;
  }, [isCustomFilterView, rawRepoGroups]);

  const activeFileStats = useMemo(() => {
    let files = 0;
    let additions = 0;
    let deletions = 0;
    for (const { allFiles } of rawRepoGroups) {
      files += allFiles.length;
      for (const item of allFiles) {
        additions += item.additions ?? 0;
        deletions += item.deletions ?? 0;
      }
    }
    return { files, additions, deletions };
  }, [rawRepoGroups]);

  const readSummary = useMemo(() => {
    const files: { workspaceRelPath: string; worktreeHash?: string | null }[] = [];
    for (const { allFiles } of rawRepoGroups) {
      for (const item of allFiles) {
        files.push({
          workspaceRelPath: item.file.workspaceRelPath || item.file.path,
          worktreeHash: item.file.worktreeHash,
        });
      }
    }
    return summarizeReadProgress(files, readEntriesMap);
  }, [rawRepoGroups, readEntriesMap]);

  const provenanceByFileKey = useMemo(() => {
    const map = new Map<string, TurnAttribution>();
    if (isHistoricalTurn || sessionTurns.length === 0) return map;
    for (const { repo, allFiles } of rawRepoGroups) {
      for (const item of allFiles) {
        const wsPath = item.file.workspaceRelPath || item.file.path;
        const prov = attributeFileToTurns(wsPath, sessionTurns);
        if (prov.latestTurn) {
          map.set(`${repo.relPath}::${item.path}`, prov.latestTurn);
        }
      }
    }
    return map;
  }, [isHistoricalTurn, sessionTurns, rawRepoGroups]);

  const filterEmptyMessage = useMemo<string | undefined>(() => {
    if (activeTurn) return `第 ${activeTurn.turnIndex + 1} 轮未检测到文件改动`;
    if (effectiveSinceLastReview) {
      if (!lastReviewed) return "尚未设置已审基线，请先点击「标记已审基线」";
      return `自上次审查（${formatClock(lastReviewed.markedAtMs)}）以来暂无新增改动`;
    }
    if (liveScope === "session") {
      if (!aiOnlySummary && sessionTurns.length === 0 && sessionFiles.length === 0) {
        return "本会话暂无记录的文件改动";
      }
      return "相对本会话基线暂无 AI 改动";
    }
    return undefined;
  }, [
    activeTurn,
    effectiveSinceLastReview,
    lastReviewed,
    liveScope,
    aiOnlySummary,
    sessionTurns.length,
    sessionFiles.length,
  ]);

  const filterEmptyAction = useMemo<{ label: string; onClick: () => void } | null>(() => {
    if (effectiveSinceLastReview && !lastReviewed) {
      return {
        label: "将当前状态标为已审基线",
        onClick: () => void handleMarkReviewedBaseline(),
      };
    }
    if (!isHistoricalTurn && liveScope === "session" && allScopeCount > 0) {
      return {
        label: `查看全部改动 (${allScopeCount})`,
        onClick: () => handleSelectLiveScope("all"),
      };
    }
    return null;
  }, [
    effectiveSinceLastReview,
    lastReviewed,
    handleMarkReviewedBaseline,
    isHistoricalTurn,
    liveScope,
    allScopeCount,
    handleSelectLiveScope,
  ]);

  const selectedTarget = useMemo<{
    repo: RepoSummary;
    file: RepoFileChange;
    loadDiff?: () => Promise<GitFileDiff | null>;
    loadDiffKey?: string;
  } | null>(() => {
    if (!selected) return null;

    if (isCustomFilterView) {
      for (const { repo, allFiles } of rawRepoGroups) {
        if (repo.relPath !== selected.repoRelPath) continue;
        const hit = allFiles.find((item) => item.path === selected.filePath);
        if (hit) {
          return {
            repo,
            file: hit.file,
            loadDiff: hit.loadDiff,
            loadDiffKey: hit.loadDiffKey,
          };
        }
      }
      return null;
    }

    if (!snapshot) return null;
    const repo = snapshot.repos.find((r) => r.relPath === selected.repoRelPath);
    if (!repo) return null;
    const primary = selected.staged ? repo.staged : repo.unstaged;
    const exact = primary.find((f) => f.path === selected.filePath);
    if (exact) return { repo, file: exact };
    const fallback =
      repo.unstaged.find((f) => f.path === selected.filePath) ??
      repo.staged.find((f) => f.path === selected.filePath);
    return fallback ? { repo, file: fallback } : null;
  }, [isCustomFilterView, rawRepoGroups, snapshot, selected]);

  // Allow Escape to close the diff viewer when focus is not inside a text input.
  useEffect(() => {
    if (!selectedTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.key !== "Escape") return;
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) {
        return;
      }
      event.preventDefault();
      setSelected(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedTarget]);

  const isFileChecked = useCallback(
    (repoRelPath: string, filePath: string) =>
      !(uncheckedByRepo[repoRelPath]?.[filePath] === true),
    [uncheckedByRepo],
  );

  const toggleFileChecked = useCallback((repoRelPath: string, filePath: string) => {
    setUncheckedByRepo((prev) => {
      const repoMap = { ...(prev[repoRelPath] ?? {}) };
      if (repoMap[filePath]) {
        delete repoMap[filePath];
      } else {
        repoMap[filePath] = true;
      }
      return { ...prev, [repoRelPath]: repoMap };
    });
  }, []);

  const toggleRepoFilesChecked = useCallback(
    (repoRelPath: string, files: UnifiedRepoFile[]) => {
      if (files.length === 0) return;
      setUncheckedByRepo((prev) => {
        const repoMap = { ...(prev[repoRelPath] ?? {}) };
        const allChecked = files.every((item) => !repoMap[item.path]);
        if (allChecked) {
          for (const item of files) repoMap[item.path] = true;
        } else {
          for (const item of files) delete repoMap[item.path];
        }
        return { ...prev, [repoRelPath]: repoMap };
      });
    },
    [],
  );

  const toggleRepoCollapse = (repoRelPath: string) => {
    setCollapsedRepos((prev) => ({ ...prev, [repoRelPath]: !prev[repoRelPath] }));
  };

  const handleFocusFile = (repo: RepoSummary, file: RepoFileChange) => {
    const next: SelectedTarget = {
      repoRelPath: repo.relPath,
      filePath: file.path,
      staged: file.staged,
    };
    setFocused(next);
    // If diff is already open in wide split mode, single-click switches the diff smoothly.
    if (isWide && selected !== null) {
      setSelected(next);
    }
  };

  const handleOpenDiff = (repo: RepoSummary, file: RepoFileChange) => {
    const next: SelectedTarget = {
      repoRelPath: repo.relPath,
      filePath: file.path,
      staged: file.staged,
    };
    setFocused(next);
    setSelected(next);
  };

  const handleCloseDiff = () => {
    setSelected(null);
  };

  const handleJumpToWorkspaceFile = (workspaceRelPath: string, line?: number, knownRelative = true) => {
    void openFileInWorkbench(workspaceRelPath, {
      tabId: tab.id,
      line,
      knownRelative,
    });
  };

  const handleGenerateCommitMessage = async (
    repo: RepoSummary,
    checkedFiles: UnifiedRepoFile[],
  ) => {
    const requestCwd = tab.cwd;
    if (!requestCwd || checkedFiles.length === 0 || busyRepo === repo.relPath) return;

    const latestGuard = useApp.getState().guard;
    if (!latestGuard?.canLaunch) {
      showToast(
        latestGuard?.reachable
          ? "Guard 闸门未开放，无法生成提交信息"
          : "ClaudeGuard 未连接，无法生成提交信息",
        "warn",
      );
      return;
    }

    cancelCommitMessageGen(repo.relPath, false);

    const controller = new AbortController();
    const seq = (genSeqRef.current.get(repo.relPath) ?? 0) + 1;
    genSeqRef.current.set(repo.relPath, seq);
    genControllersRef.current.set(repo.relPath, controller);
    setGeneratingRepos((prev) => ({ ...prev, [repo.relPath]: true }));

    const isStale = () =>
      controller.signal.aborted ||
      activeCwdRef.current !== requestCwd ||
      genSeqRef.current.get(repo.relPath) !== seq;

    try {
      const stagedByPath = new Map(repo.staged.map((f) => [f.path, f]));
      const unstagedByPath = new Map(repo.unstaged.map((f) => [f.path, f]));

      const fileContexts: CommitFileContext[] = checkedFiles.map((item) => {
        const stagedChange = stagedByPath.get(item.path);
        const unstagedChange = unstagedByPath.get(item.path);
        return {
          path: item.path,
          oldPath: stagedChange?.oldPath ?? unstagedChange?.oldPath ?? item.file.oldPath ?? null,
          status: item.file.status,
          hasStaged: Boolean(stagedChange),
          hasUnstaged: Boolean(unstagedChange),
          additions: item.additions,
          deletions: item.deletions,
        };
      });

      const maxFetchBudget = Math.ceil(DEFAULT_MAX_TOTAL_DIFF_CHARS * 1.25);
      const fetchLimit = Math.min(fileContexts.length, DEFAULT_MAX_DIFF_FILES);
      const batchSize = 6;
      let collectedDiffChars = 0;

      for (
        let start = 0;
        start < fetchLimit && collectedDiffChars < maxFetchBudget;
        start += batchSize
      ) {
        if (isStale()) return;
        const batchIndices: number[] = [];
        for (let i = start; i < Math.min(start + batchSize, fetchLimit); i += 1) {
          batchIndices.push(i);
        }

        const batchResults = await Promise.all(
          batchIndices.map(async (idx) => {
            const ctx = fileContexts[idx];
            const stagedChange = stagedByPath.get(ctx.path);
            const unstagedChange = unstagedByPath.get(ctx.path);
            const parts: { label?: string; diff: GitFileDiff }[] = [];

            if (stagedChange) {
              try {
                const diff = await bridge.gitFileDiff(
                  requestCwd,
                  repo.relPath,
                  ctx.path,
                  true,
                  false,
                );
                parts.push({ label: unstagedChange ? "[staged]" : undefined, diff });
              } catch {
                // keep file in summary list even if diff read fails
              }
            }
            if (unstagedChange) {
              try {
                const diff = await bridge.gitFileDiff(
                  requestCwd,
                  repo.relPath,
                  ctx.path,
                  false,
                  unstagedChange.status === "untracked",
                );
                parts.push({ label: stagedChange ? "[unstaged]" : undefined, diff });
              } catch {
                // keep file in summary list even if diff read fails
              }
            }

            const snippetParts = parts
              .map(({ label, diff }) => {
                const snippet = formatGitFileDiffSnippet(diff);
                if (!snippet) return "";
                return label ? `${label}\n${snippet}` : snippet;
              })
              .filter(Boolean);

            return {
              idx,
              diffSnippet: snippetParts.join("\n\n"),
              isBinary: parts.some(({ diff }) => diff.isBinary),
              isTruncated: parts.some(({ diff }) => diff.isTruncated),
            };
          }),
        );

        for (const res of batchResults) {
          const target = fileContexts[res.idx];
          if (res.diffSnippet) {
            target.diffSnippet = res.diffSnippet;
            collectedDiffChars += res.diffSnippet.length;
          }
          if (res.isBinary) target.isBinary = true;
          if (res.isTruncated) target.isTruncated = true;
        }
      }

      if (isStale()) return;

      const prompt = buildCommitMessagePrompt({
        repoName: repo.name,
        branch: repo.branch,
        files: fileContexts,
      });

      const generated = await generateCommitMessage({
        cwd: repo.absPath || requestCwd,
        prompt,
        model: tab.model,
        tabId: tab.id,
        signal: controller.signal,
      });

      if (isStale()) return;

      setCommitDrafts((prev) => ({
        ...prev,
        [repo.relPath]: generated,
      }));

      requestAnimationFrame(() => {
        const textarea = commitTextareaRefs.current[repo.relPath];
        if (!textarea) return;
        textarea.focus();
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      });
    } catch (err) {
      if (isStale() || isAbortError(err)) return;
      showToast(`生成提交信息失败：${formatError(err)}`, "error");
    } finally {
      if (genSeqRef.current.get(repo.relPath) === seq) {
        genControllersRef.current.delete(repo.relPath);
        setGeneratingRepos((prev) => {
          if (!prev[repo.relPath]) return prev;
          const next = { ...prev };
          delete next[repo.relPath];
          return next;
        });
      }
    }
  };

  const runCommit = async (
    repo: RepoSummary,
    checkedPaths: string[],
    andPush: boolean,
  ) => {
    const message = (commitDrafts[repo.relPath] ?? "").trim();
    if (!tab.cwd || !message || checkedPaths.length === 0 || busyRepo) return;
    cancelCommitMessageGen(repo.relPath, false);
    setBusyAction({ repo: repo.relPath, kind: andPush ? "commit_push" : "commit" });
    try {
      const res = await bridge.gitCommit(
        tab.cwd,
        repo.relPath,
        message,
        false,
        checkedPaths,
      );
      if (!res.ok) {
        showToast(res.message, "error");
        return;
      }

      showToast(res.message, "info");
      setCommitDrafts((prev) => ({ ...prev, [repo.relPath]: "" }));
      setUncheckedByRepo((prev) => {
        const repoMap = prev[repo.relPath];
        if (!repoMap) return prev;
        const nextRepoMap = { ...repoMap };
        for (const p of checkedPaths) delete nextRepoMap[p];
        return { ...prev, [repo.relPath]: nextRepoMap };
      });

      if (andPush) {
        const pushRes = await bridge.gitSync(tab.cwd, repo.relPath, "push");
        if (pushRes.ok) {
          showToast(pushRes.output || "推送成功", "info");
        } else {
          showToast(pushRes.output || "推送失败", "error");
        }
      }

      await refreshGit();
    } catch (err) {
      showToast(formatError(err), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const runSync = async (repo: RepoSummary, action: "pull" | "push") => {
    if (!tab.cwd || busyRepo) return;
    setBusyAction({ repo: repo.relPath, kind: action });
    try {
      const res = await bridge.gitSync(tab.cwd, repo.relPath, action);
      if (res.ok) {
        showToast(res.output || `${action} 成功`, "info");
        await refreshGit();
      } else {
        showToast(res.output || `${action} 失败`, "error");
      }
    } catch (err) {
      showToast(formatError(err), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const showSplitDiff = isWide && selectedTarget !== null;

  const renderGitTree = () => (
    <div
      style={showSplitDiff ? { width: listWidth } : undefined}
      className={`relative flex min-h-0 flex-col bg-canvas ${
        showSplitDiff ? "shrink-0 border-r border-line" : "flex-1"
      }`}
    >
      {showSplitDiff && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整文件列表宽度"
          onMouseDown={(event) => startColumnDrag(event, {
            startWidth: listWidth,
            direction: 1,
            min: 220,
            max: Math.max(220, Math.min(640, panelWidth - 360)),
            onChange: (width) => setDragListWidth(width),
            onEnd: (width, _overshoot, moved) => {
              setDragListWidth(null);
              if (moved) setReviewListWidth(width);
            },
          })}
          onDoubleClick={() => setReviewListWidth(300)}
          className="group absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize"
        >
          <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-blue/60" />
        </div>
      )}
      {/* Git Toolbar */}
      <div className="shrink-0 border-b border-line/70 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-muted">
            <IconGitBranch size={13} className="shrink-0 text-blue" />
            <span className="truncate font-medium text-ink">
              {isHistoricalTurn && activeTurn
                ? `第 ${activeTurn.turnIndex + 1} 轮快照`
                : effectiveSinceLastReview
                  ? "自上次审查"
                  : liveScope === "session"
                    ? "本会话改动"
                    : snapshot
                      ? `${snapshot.repos.length} 个仓库`
                      : "Git 仓库"}
            </span>
            {activeFileStats.files > 0 && (
              <span className="shrink-0 text-subtle">
                · {activeFileStats.files} 变更
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {(activeFileStats.additions > 0 || activeFileStats.deletions > 0) && (
              <span className="mr-1 font-mono text-[11px]">
                {activeFileStats.additions > 0 && (
                  <span className="text-ok">+{activeFileStats.additions}</span>
                )}
                {activeFileStats.additions > 0 && activeFileStats.deletions > 0 && " "}
                {activeFileStats.deletions > 0 && (
                  <span className="text-danger">−{activeFileStats.deletions}</span>
                )}
              </span>
            )}
            <button
              type="button"
              disabled={refreshing || baselineLoading || !tab.cwd}
              onClick={refreshAll}
              title="刷新状态"
              aria-label="刷新状态"
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconRefresh
                size={13}
                className={refreshing || baselineLoading ? "animate-spin" : ""}
              />
            </button>
          </div>
        </div>

        {/* Search + Filter toggles */}
        <div className="mt-2 flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <IconSearch
              size={12}
              className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-subtle"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="过滤文件 / 路径 / 仓库…"
              className="h-7 w-full rounded-md border border-line bg-surface-2 pl-6.5 pr-6 text-[11.5px] text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-ink"
              >
                <IconX size={11} />
              </button>
            )}
          </div>

          {!isCustomFilterView && (
            <button
              type="button"
              onClick={() => setOnlyChangedRepos((v) => !v)}
              aria-pressed={onlyChangedRepos}
              title="仅显示有变更的仓库"
              className={`h-7 shrink-0 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                onlyChangedRepos
                  ? "border-blue/35 bg-blue-soft text-blue"
                  : "border-line bg-surface-2 text-muted hover:bg-hover hover:text-ink"
              }`}
            >
              仅变更
            </button>
          )}
        </div>
      </div>

      {/* Repo Cards List */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5">
        {!tab.cwd ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1.5 px-4 text-center">
            <IconGitBranch size={20} className="text-subtle" />
            <span className="text-[12.5px] text-muted">请先选择工作区文件夹</span>
          </div>
        ) : snapshotError && !isHistoricalTurn ? (
          <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-[12px] text-danger">
            <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">扫描仓库失败：{snapshotError}</span>
          </div>
        ) : (!snapshot && !isHistoricalTurn) || (isCustomFilterView && !isHistoricalTurn && baselineLoading) ? (
          <div className="flex h-32 items-center justify-center gap-2 text-[12px] text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>{isCustomFilterView ? "正在计算增量差异…" : "正在扫描工作区仓库…"}</span>
          </div>
        ) : repoEntries.length === 0 ? (
          <div className="flex h-44 flex-col items-center justify-center gap-2 px-4 text-center text-[12px] text-muted">
            <IconGitBranch size={20} className="text-subtle" />
            <span>
              {filterEmptyMessage ??
                (snapshot && snapshot.repos.length === 0
                  ? "当前目录及子目录中未检测到 Git 仓库。"
                  : "没有匹配的仓库或文件变更。")}
            </span>
            {filterEmptyAction && (
              <button
                type="button"
                disabled={effectiveSinceLastReview && !lastReviewed && markingBaseline}
                onClick={filterEmptyAction.onClick}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                {effectiveSinceLastReview && !lastReviewed && <IconFlag size={12} />}
                <span>{filterEmptyAction.label}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {repoEntries.map(({ repo, allFiles, visibleFiles }) => {
              const isCollapsed = collapsedRepos[repo.relPath] === true;
              const commitMsg = commitDrafts[repo.relPath] ?? "";
              const isRepoBusy = busyRepo === repo.relPath;
              const isPullingRepo = busyAction?.repo === repo.relPath && busyAction.kind === "pull";
              const isPushingRepo = busyAction?.repo === repo.relPath && busyAction.kind === "push";
              const isCommittingRepo = busyAction?.repo === repo.relPath && busyAction.kind === "commit";
              const isCommitPushingRepo = busyAction?.repo === repo.relPath && busyAction.kind === "commit_push";
              const isGeneratingRepo = generatingRepos[repo.relPath] === true;
              const checkedFiles = allFiles.filter((item) =>
                isFileChecked(repo.relPath, item.path),
              );
              const checkedPaths = checkedFiles.map((item) => item.path);
              const checkedCount = checkedFiles.length;
              const generateDisabled =
                !isGeneratingRepo && (isRepoBusy || checkedCount === 0 || !canLaunch);
              const generateTitle = isGeneratingRepo
                ? "点击取消生成"
                : isRepoBusy
                  ? "正在提交或同步，请稍候"
                  : checkedCount === 0
                    ? "请先勾选至少一个变更文件"
                    : !canLaunch
                      ? guard?.reachable
                        ? "ClaudeGuard 闸门未开放，暂不可用"
                        : "ClaudeGuard 未连接，暂不可用"
                      : "使用临时后台会话根据已选变更生成提交信息";
              const textareaRows = Math.min(5, Math.max(2, commitMsg.split("\n").length));
              const allVisibleChecked =
                visibleFiles.length > 0 &&
                visibleFiles.every((item) => isFileChecked(repo.relPath, item.path));
              const someVisibleChecked = visibleFiles.some((item) =>
                isFileChecked(repo.relPath, item.path),
              );

              return (
                <div
                  key={repo.relPath}
                  className="rounded-[10px] border border-line bg-surface/50"
                >
                  {/* Repo Header */}
                  <div className="flex items-center justify-between gap-1.5 px-2 py-2">
                    <button
                      type="button"
                      onClick={() => toggleRepoCollapse(repo.relPath)}
                      className="flex min-w-0 flex-1 items-start gap-1.5 text-left"
                    >
                      <span className="mt-0.5 shrink-0 text-muted">
                        {isCollapsed ? (
                          <IconChevronRight size={13} />
                        ) : (
                          <IconChevronDown size={13} />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-semibold text-ink">
                            {repo.name}
                          </span>
                          {allFiles.length > 0 ? (
                            <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px font-mono text-[10px] font-medium text-blue">
                              {allFiles.length}
                            </span>
                          ) : (
                            <span className="shrink-0 font-mono text-[10px] text-subtle">
                              clean
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-muted">
                          <IconGitBranch size={10} className="shrink-0 text-subtle" />
                          <span className="truncate">
                            {repo.detached ? `detached@${repo.branch}` : repo.branch}
                          </span>
                        </div>
                      </div>
                    </button>

                    {/* Borderless Pull & Push Actions */}
                    {!isHistoricalTurn && (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          disabled={isRepoBusy}
                          aria-busy={isPullingRepo}
                          onClick={() => void runSync(repo, "pull")}
                          title="拉取远程更新 (git pull --ff-only)"
                          aria-label={`拉取 ${repo.name}`}
                          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {isPullingRepo ? (
                            <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
                          ) : (
                            <IconCloudDownload size={12.5} />
                          )}
                          <span>拉取</span>
                          {repo.behind > 0 && (
                            <span className="font-mono text-[10px] text-warn">
                              ↓{repo.behind}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isRepoBusy}
                          aria-busy={isPushingRepo}
                          onClick={() => void runSync(repo, "push")}
                          title="推送到远程 (git push)"
                          aria-label={`推送 ${repo.name}`}
                          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {isPushingRepo ? (
                            <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
                          ) : (
                            <IconCloudUpload size={12.5} />
                          )}
                          <span>推送</span>
                          {repo.ahead > 0 && (
                            <span className="font-mono text-[10px] text-ok">
                              ↑{repo.ahead}
                            </span>
                          )}
                        </button>
                      </div>
                    )}
                  </div>

                  {repo.error && (
                    <div className="border-t border-danger/25 bg-danger/10 px-2.5 py-1.5 font-mono text-[11px] text-danger">
                      {repo.error}
                    </div>
                  )}

                  {/* Unified Deduplicated File Checklist */}
                  {!isCollapsed && allFiles.length > 0 && (
                    <>
                      {visibleFiles.length > 0 && (
                        <div className="border-t border-line/60 px-1.5 py-2">
                          <div className="mb-1 flex items-center justify-between gap-2 px-2 py-0.5">
                            <div className="flex items-center gap-2">
                              {!isHistoricalTurn && (
                                <MasterCheckbox
                                  checked={allVisibleChecked}
                                  indeterminate={someVisibleChecked && !allVisibleChecked}
                                  onChange={() =>
                                    toggleRepoFilesChecked(repo.relPath, visibleFiles)
                                  }
                                  label={`全选 ${repo.name} 变更文件`}
                                />
                              )}
                              <span className="font-mono text-[10.5px] font-medium text-muted">
                                {isHistoricalTurn
                                  ? `变更文件 (${allFiles.length})`
                                  : `变更文件（已选 ${checkedCount}/${allFiles.length}）`}
                              </span>
                            </div>
                            {!selectedTarget && (
                              <span className="shrink-0 text-[10.5px] text-subtle">
                                双击查看 Diff
                              </span>
                            )}
                          </div>

                          <div className="flex flex-col gap-0.5">
                            {visibleFiles.map((item) => {
                              const wsPath = item.file.workspaceRelPath || item.file.path;
                              const normPath = normalizeReviewPath(wsPath);
                              const readStatus = getFileReadStatus(readEntriesMap?.[normPath], {
                                worktreeHash: item.file.worktreeHash,
                              });
                              const latestTurn = provenanceByFileKey.get(
                                `${repo.relPath}::${item.path}`,
                              );
                              return (
                                <FileChangeRow
                                  key={item.path}
                                  item={item}
                                  focused={
                                    focused?.repoRelPath === repo.relPath &&
                                    focused?.filePath === item.path
                                  }
                                  diffOpen={
                                    selectedTarget?.repo.relPath === repo.relPath &&
                                    selectedTarget?.file.path === item.path
                                  }
                                  checked={isFileChecked(repo.relPath, item.path)}
                                  readStatus={readStatus}
                                  latestTurn={latestTurn}
                                  readOnly={isHistoricalTurn}
                                  onClick={() => handleFocusFile(repo, item.file)}
                                  onOpenDiff={() => handleOpenDiff(repo, item.file)}
                                  onJumpToFile={() => handleJumpToWorkspaceFile(wsPath)}
                                  onToggleCheck={() =>
                                    toggleFileChecked(repo.relPath, item.path)
                                  }
                                  onToggleRead={() =>
                                    useReviewStore.getState().toggleFileRead({
                                      sessionKey,
                                      workspaceRelPath: wsPath,
                                      worktreeHash: item.file.worktreeHash,
                                    })
                                  }
                                  onJumpToTurn={handleJumpToTurn}
                                />
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Always-visible Commit Footer (live views only; allowed in 本会话 per 顺位 7 Q3) */}
                      {!isHistoricalTurn && (
                        <div className="border-t border-line/60 bg-surface-2/50 px-2.5 py-2">
                        {liveScope === "session" && !effectiveSinceLastReview && otherWorkspaceDirtyCount > 0 && (
                          <div className="mb-1.5 flex items-start justify-between gap-2 text-[10.5px] leading-[1.4] text-muted">
                            <span className="min-w-0 flex-1">
                              当前仅含本会话改动，未包含其余 {otherWorkspaceDirtyCount} 个工作区改动
                            </span>
                            <button
                              type="button"
                              onClick={() => handleSelectLiveScope("all")}
                              className="shrink-0 font-medium text-blue transition-colors hover:underline"
                            >
                              查看全部
                            </button>
                          </div>
                        )}
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="text-[10.5px] font-medium text-muted">
                            提交信息
                          </span>
                          {tab.harness === "claude" && <button
                            type="button"
                            disabled={generateDisabled}
                            onClick={() => {
                              if (isGeneratingRepo) {
                                cancelCommitMessageGen(repo.relPath, true);
                              } else {
                                void handleGenerateCommitMessage(repo, checkedFiles);
                              }
                            }}
                            title={generateTitle}
                            aria-label={
                              isGeneratingRepo
                                ? `取消生成 ${repo.name} 提交信息`
                                : `AI 生成 ${repo.name} 提交信息`
                            }
                            className={`-mr-1 inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors ${
                              isGeneratingRepo
                                ? "text-blue hover:bg-hover hover:text-ink"
                                : "text-muted hover:bg-hover hover:text-ink"
                            }`}
                          >
                            {isGeneratingRepo ? (
                              <>
                                <span className="spinner !h-2.5 !w-2.5 !border-blue !border-t-transparent" />
                                <span>生成中…</span>
                              </>
                            ) : (
                              <>
                                <IconSparkles size={11.5} />
                                <span>AI 生成</span>
                              </>
                            )}
                          </button>}
                        </div>
                        <textarea
                          ref={(el) => {
                            if (el) {
                              commitTextareaRefs.current[repo.relPath] = el;
                            } else {
                              delete commitTextareaRefs.current[repo.relPath];
                            }
                          }}
                          rows={textareaRows}
                          value={commitMsg}
                          onChange={(e) =>
                            setCommitDrafts((prev) => ({
                              ...prev,
                              [repo.relPath]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                              e.preventDefault();
                              void runCommit(repo, checkedPaths, false);
                            }
                          }}
                          placeholder="输入提交信息（⌘+Enter 提交）…"
                          className="w-full resize-none rounded-md border border-line bg-canvas px-2 py-1.5 text-[11.5px] text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
                        />
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <span className="font-mono text-[10.5px] text-muted">
                            已选 {checkedCount}/{allFiles.length} 个文件
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={
                                isRepoBusy || checkedCount === 0 || !commitMsg.trim()
                              }
                              aria-busy={isCommittingRepo}
                              onClick={() => void runCommit(repo, checkedPaths, false)}
                              className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-[11px] font-medium text-accent-ink transition-opacity hover:opacity-90"
                            >
                              {isCommittingRepo && (
                                <span className="spinner !h-2.5 !w-2.5 !border-accent-ink !border-t-transparent" aria-hidden="true" />
                              )}
                              <span>提交 ({checkedCount})</span>
                            </button>
                            <button
                              type="button"
                              disabled={
                                isRepoBusy || checkedCount === 0 || !commitMsg.trim()
                              }
                              aria-busy={isCommitPushingRepo}
                              onClick={() => void runCommit(repo, checkedPaths, true)}
                              className="inline-flex h-6 items-center gap-1 rounded-md border border-line bg-surface-2 px-2 text-[11px] font-medium text-ink transition-colors hover:bg-hover"
                            >
                              {isCommitPushingRepo && (
                                <span className="spinner !h-2.5 !w-2.5 !border-blue !border-t-transparent" aria-hidden="true" />
                              )}
                              <span>提交并推送</span>
                            </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  const activeTurnIdx = activeTurn
    ? sessionTurns.findIndex((t) => t.key === activeTurn.key)
    : -1;

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 flex-1 flex-col bg-canvas">
      {/* Row 1: Unified Scope Control (顺位 7 + 顺位 11 + 顺位 1) + Orthogonal View Toggle + Checkpoints */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {/* Compact removable historical turn chip (顺位 1 & 顺位 7 Q1 Option B) */}
          {activeTurn && (
            <div ref={turnMenuRef} className="relative shrink-0">
              <div className="inline-flex h-7 items-center rounded-lg border border-blue/30 bg-blue-soft/80 pl-2 pr-1 text-[11.5px] font-medium text-blue">
                <button
                  type="button"
                  onClick={() => {
                    if (sessionTurns.length > 1) setTurnMenuOpen((v) => !v);
                  }}
                  title={
                    sessionTurns.length > 1
                      ? "点击切换其他历史轮次"
                      : activeTurn.promptPreview || `第 ${activeTurn.turnIndex + 1} 轮快照`
                  }
                  className={`inline-flex items-center gap-1 ${
                    sessionTurns.length > 1 ? "cursor-pointer hover:opacity-85" : "cursor-default"
                  }`}
                >
                  <span>第 {activeTurn.turnIndex + 1} 轮</span>
                  {sessionTurns.length > 1 && <IconChevronDown size={11} className="opacity-75" />}
                </button>
                <button
                  type="button"
                  onClick={handleExitHistoricalTurn}
                  title="退出单轮视图，返回实时改动"
                  aria-label="退出单轮视图"
                  className="ml-0.5 flex h-4.5 w-4.5 items-center justify-center rounded text-blue/80 transition-colors hover:bg-blue/15 hover:text-blue"
                >
                  <IconX size={11} />
                </button>
              </div>

              {turnMenuOpen && sessionTurns.length > 1 && (
                <div
                  role="menu"
                  aria-label="选择历史轮次"
                  className="popover-panel absolute left-0 top-8 z-30 flex max-h-[260px] w-[260px] flex-col gap-0.5 overflow-y-auto p-1.5"
                >
                  {sessionTurns.map((turn) => {
                    const isCurrent = turn.key === activeTurn.key;
                    return (
                      <button
                        key={turn.key}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActiveTurnKey(turn.key);
                          setTurnMenuOpen(false);
                          setSelected(null);
                        }}
                        className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11.5px] transition-colors ${
                          isCurrent
                            ? "bg-blue-soft text-blue font-medium"
                            : "text-ink hover:bg-hover"
                        }`}
                      >
                        <span className="shrink-0 font-mono text-[11px]">
                          第 {turn.turnIndex + 1} 轮
                        </span>
                        <span className="min-w-0 flex-1 truncate text-muted">
                          {turn.promptPreview || `${turn.files.length} 个文件`}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-subtle">
                          {turn.files.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Unified Top-Bar Scope Segmented Control: [本会话 N | 全部改动 M] */}
          <div
            role="tablist"
            aria-label="审查范围切换"
            className="inline-flex h-7 items-center rounded-lg border border-line bg-surface p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={!isHistoricalTurn && liveScope === "session"}
              onClick={() => handleSelectLiveScope("session")}
              title="查看本会话累计产生的改动（自动过滤会话前已有的工作区修改）"
              className={`inline-flex h-full items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${
                !isHistoricalTurn && liveScope === "session"
                  ? "bg-surface-2 text-ink shadow-xs"
                  : "text-muted hover:text-ink"
              }`}
            >
              <span>本会话</span>
              {sessionScopeCount > 0 && (
                <span
                  className={`rounded-full px-1.5 py-px font-mono text-[10px] leading-[13px] ${
                    !isHistoricalTurn && liveScope === "session"
                      ? "bg-blue-soft text-blue"
                      : scopesMatchIdentically
                        ? "text-subtle"
                        : "bg-hover text-muted"
                  }`}
                >
                  {sessionScopeCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isHistoricalTurn && liveScope === "all"}
              onClick={() => handleSelectLiveScope("all")}
              title="查看当前工作区全部未提交 Git 改动"
              className={`inline-flex h-full items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${
                !isHistoricalTurn && liveScope === "all"
                  ? "bg-surface-2 text-ink shadow-xs"
                  : "text-muted hover:text-ink"
              }`}
            >
              <span>全部改动</span>
              {allScopeCount > 0 && (
                <span
                  className={`rounded-full px-1.5 py-px font-mono text-[10px] leading-[13px] ${
                    !isHistoricalTurn && liveScope === "all"
                      ? "bg-blue-soft text-blue"
                      : scopesMatchIdentically
                        ? "text-subtle"
                        : "bg-hover text-muted"
                  }`}
                >
                  {allScopeCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Orthogonal View Toggle (仓库视图 ↔ 简洁文件, global memory) + Checkpoints */}
        <div className="flex shrink-0 items-center gap-0.5">
          {!useNonGitSessionFallback && (
            <div className="mr-1 inline-flex items-center gap-0.5" role="group" aria-label="视图模式">
              <button
                type="button"
                aria-pressed={reviewViewMode === "repo"}
                onClick={() => updateSettings({ reviewViewMode: "repo" })}
                title="仓库视图"
                aria-label="仓库视图"
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
                  reviewViewMode === "repo" ? "bg-active text-ink" : "text-muted"
                }`}
              >
                <IconFolderTree size={13.5} />
              </button>
              <button
                type="button"
                aria-pressed={reviewViewMode === "files"}
                onClick={() => updateSettings({ reviewViewMode: "files" })}
                title="简洁文件视图"
                aria-label="简洁文件视图"
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
                  reviewViewMode === "files" ? "bg-active text-ink" : "text-muted"
                }`}
              >
                <IconList size={13.5} />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setCheckpointsOpen((v) => !v)}
            aria-expanded={checkpointsOpen}
            title="会话检查点与恢复"
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] transition-colors hover:bg-hover hover:text-ink ${
              checkpointsOpen ? "bg-active text-ink" : "text-muted"
            }`}
          >
            <IconHistory size={13} />
            {panelWidth === 0 || panelWidth >= 430 ? <span>检查点</span> : null}
            {allCheckpoints.length > 0 && (
              <span className="font-mono text-[10.5px] text-subtle">
                {allCheckpoints.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Checkpoints Popover (顺位 10) */}
      {checkpointsOpen && (
        <CheckpointsPopover
          cwd={tab.cwd}
          sessionKey={sessionKey}
          checkpoints={allCheckpoints}
          onClose={() => setCheckpointsOpen(false)}
          onRestored={refreshAll}
        />
      )}

      {/* Row 2: Historical Turn Context Strip (顺位 1) OR Since-Last-Review + Read Progress Strip (顺位 8 & 顺位 9) */}
      {activeTurn ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-blue/20 bg-blue-soft/30 px-3 py-1.5 text-[11.5px]">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <IconHistory size={12.5} className="shrink-0 text-blue" />
            <span className="shrink-0 font-medium text-blue">
              第 {activeTurn.turnIndex + 1} 轮历史 Diff
            </span>
            {activeTurn.promptPreview && (
              <span
                title={activeTurn.promptPreview}
                className="min-w-0 truncate text-muted"
              >
                · {activeTurn.promptPreview}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {sinceLastReview && (
              <span className="mr-1 text-[10.5px] text-subtle" title="退出历史轮次后自动恢复">
                增量过滤已暂停
              </span>
            )}
            {sessionTurns.length > 1 && (
              <div className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  disabled={activeTurnIdx <= 0}
                  onClick={() => {
                    const prev = sessionTurns[activeTurnIdx - 1];
                    if (prev) {
                      setActiveTurnKey(prev.key);
                      setSelected(null);
                    }
                  }}
                  title="上一轮"
                  aria-label="上一轮"
                  className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  ‹
                </button>
                <button
                  type="button"
                  disabled={activeTurnIdx < 0 || activeTurnIdx >= sessionTurns.length - 1}
                  onClick={() => {
                    const next = sessionTurns[activeTurnIdx + 1];
                    if (next) {
                      setActiveTurnKey(next.key);
                      setSelected(null);
                    }
                  }}
                  title="下一轮"
                  aria-label="下一轮"
                  className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  ›
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={handleExitHistoricalTurn}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
            >
              <span>返回实时</span>
            </button>
          </div>
        </div>
      ) : !useNonGitSessionFallback ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line/60 bg-surface/35 px-3 py-1">
          {/* 顺位 9: Since last review toggle + mark reviewed baseline */}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-pressed={sinceLastReview}
              onClick={() => {
                setSinceLastReview((v) => !v);
                setSelected(null);
              }}
              title={
                lastReviewed
                  ? `仅看自上次审查（${formatClock(lastReviewed.markedAtMs)}）以来的新增改动`
                  : "仅看自上次审查以来的新增改动"
              }
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors ${
                sinceLastReview
                  ? "bg-blue-soft text-blue"
                  : "text-muted hover:bg-hover hover:text-ink"
              }`}
            >
              <span>自上次审查</span>
              {lastReviewed && (
                <span className="font-mono text-[10px] opacity-75">
                  {formatClock(lastReviewed.markedAtMs)}
                </span>
              )}
            </button>
            <button
              type="button"
              disabled={!tab.cwd || markingBaseline}
              onClick={() => void handleMarkReviewedBaseline()}
              title={
                lastReviewed
                  ? `将当前工作区标为已审基线（上次：${formatClock(lastReviewed.markedAtMs)}）`
                  : "将当前工作区标为已审基线"
              }
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {justMarkedBaseline ? (
                <IconCheck size={12} className="text-ok" />
              ) : (
                <IconFlag size={11.5} />
              )}
              <span>{justMarkedBaseline ? "已标记" : "标记已审基线"}</span>
            </button>
          </div>

          {/* 顺位 8: Concise read progress (repo view; flat view displays it inline with file count) */}
          {reviewViewMode !== "files" && readSummary.totalCount > 0 && (
            <span
              className="inline-flex items-center gap-1 font-mono text-[11px] text-muted"
              title={
                readSummary.updatedCount > 0
                  ? `${readSummary.updatedCount} 个已读文件有新改动`
                  : "文件已读进度"
              }
            >
              <span>
                已读 {readSummary.readCount}/{readSummary.totalCount}
              </span>
              {readSummary.updatedCount > 0 && (
                <span className="h-1.5 w-1.5 rounded-full bg-warn" />
              )}
            </span>
          )}
        </div>
      ) : null}

      {/* Main Body */}
      {useNonGitSessionFallback ? (
        <SessionChangesView
          files={sessionFiles}
          onJumpToFile={(filePath) => handleJumpToWorkspaceFile(filePath, undefined, false)}
          reveal={sessionReveal}
        />
      ) : reviewViewMode === "files" ? (
        <FlatReviewFilesView
          cwd={tab.cwd}
          snapshot={snapshot}
          refreshing={refreshing || baselineLoading}
          snapshotError={isHistoricalTurn ? null : snapshotError}
          onRefresh={refreshAll}
          onJumpToFile={(workspaceRelPath, line) =>
            handleJumpToWorkspaceFile(workspaceRelPath, line)
          }
          revealKey={flatReveal?.key ?? null}
          revealSeq={flatReveal?.seq ?? 0}
          onSwitchToSession={() => handleSelectLiveScope("session")}
          sessionFileCount={sessionScopeCount}
          entriesOverride={activeFlatEntries}
          emptyMessage={filterEmptyMessage}
          emptyAction={filterEmptyAction}
          sessionKey={sessionKey}
          tabId={tab.id}
          readOnlySnapshot={isHistoricalTurn}
          onJumpToTurn={handleJumpToTurn}
        />
      ) : isWide ? (
        <div className="flex min-h-0 flex-1">
          {renderGitTree()}
          {selectedTarget && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <GitDiffViewer
                cwd={tab.cwd}
                repo={selectedTarget.repo}
                file={selectedTarget.file}
                isWide
                onClose={handleCloseDiff}
                onJumpToFile={(line) =>
                  handleJumpToWorkspaceFile(selectedTarget.file.workspaceRelPath, line)
                }
                onAfterMutate={refreshAll}
                tabId={tab.id}
                sessionKey={sessionKey}
                loadDiff={selectedTarget.loadDiff}
                loadDiffKey={selectedTarget.loadDiffKey}
                readOnlySnapshot={isHistoricalTurn}
                sourceTurnIndex={activeTurn?.turnIndex ?? null}
                onJumpToTurn={handleJumpToTurn}
              />
            </div>
          )}
        </div>
      ) : selectedTarget ? (
        <GitDiffViewer
          cwd={tab.cwd}
          repo={selectedTarget.repo}
          file={selectedTarget.file}
          isWide={false}
          showBackButton
          onBack={handleCloseDiff}
          onClose={handleCloseDiff}
          onJumpToFile={(line) =>
            handleJumpToWorkspaceFile(selectedTarget.file.workspaceRelPath, line)
          }
          onOpenFullscreen={!fullscreen ? onRequestFullscreen : undefined}
          onAfterMutate={refreshAll}
          tabId={tab.id}
          sessionKey={sessionKey}
          loadDiff={selectedTarget.loadDiff}
          loadDiffKey={selectedTarget.loadDiffKey}
          readOnlySnapshot={isHistoricalTurn}
          sourceTurnIndex={activeTurn?.turnIndex ?? null}
          onJumpToTurn={handleJumpToTurn}
        />
      ) : (
        renderGitTree()
      )}
    </div>
  );
}
