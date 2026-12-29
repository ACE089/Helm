import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { SelectionThumb } from "./SelectionMotion";
import { isImeComposing } from "./ime";
import {
  commitRuntime,
  commitUnavailableReason,
  useApp,
  type TabState,
} from "../app-store";
import { bridge } from "../bridge";
import { groupChatItems } from "../chat/turn-groups";
import type {
  GitDiffContextSource,
  GitFileDiff,
  GitFileStatus,
  RepoFileChange,
  RepoSummary,
  TreeDiffStatus,
  WorkspaceGitSnapshot,
} from "../bridge/types";
import {
  buildPreCommitReviewedSnapshot,
  buildRepoFileMap,
  diffPreCommitSnapshot,
  filterFreshCommitPaths,
  findMixedStagedFiles,
  isCommitMessageStale,
  type PreCommitDriftResult,
  type PreCommitReviewedSnapshot,
} from "../git/commit-consistency";
import {
  cancelCommitGeneration,
  cancelCommitGenerations,
  hydrateCommitDrafts,
  setCommitDraft,
  startCommitGeneration,
  useCommitDrafts,
  useCommitGenBaselines,
  useCommitGenTasks,
  useCommitFocusRequest,
} from "../git/commit-gen";
import { commitFileKey, retainCommitFiles, toggleCommitFiles } from "../git/commit-selection";
import { resolveCommitDiffBase } from "../git/commit-history";
import { conflicts, merging } from "../git/merge";
import { publishGitChangedCount, registerGitChangedCountRefresh } from "../git/changed-count";
import { publishGitFileStatusesFromSnapshot } from "../git/file-statuses";
import { GitBranchMenu, GitCreateBranchDialog } from "./GitBranches";
import {
  GitCommitHistoryDialog,
  type OpenCommitInReviewPayload,
} from "./GitCommitHistoryDialog";
import { GitModal } from "./GitControls";
import { GitMergeDialog } from "./GitMergeDialog";
import { GitPushDialog } from "./GitPushDialog";
import { writeClipboardText } from "./clipboard";
import { RecoveredMergeDrafts } from "./MergeEditor";
import { MergePanel } from "./MergePanel";
import { formatDisplayPath } from "../git/path-format";
import { msg, useUiLanguage } from "../locale";
import {
  attributeFileToTurns,
  displayCheckpointLabel,
  getFileReadStatus,
  listSessionCheckpoints,
  normalizeReviewPath,
  resolveSessionKey,
  summarizeReadProgress,
  useReviewStore,
  type Checkpoint,
  type FileReadStatus,
  type RestorePreview,
  type TurnAttribution,
  type TurnRecord,
  type UnifiedCheckpoint,
} from "../review/store";
import {
  aggregateSessionTurnFiles,
  filterActiveSessionTurns,
  loadAggregatedSessionFileDiff,
  resolveNetSessionFiles,
  type AggregatedSessionFile,
} from "../review/session-changes";
import {
  extractChangedFiles,
  type ChangedFileSummary,
  type FileEditOperation,
} from "./ChangesDrawer";
import { useDiffSources } from "../git/diff-drafts";
import { GitDiffViewer, InlineGitDiffPreview } from "./GitDiffViewer";
import {
  FlatReviewFilesView,
  flattenSnapshotFiles,
  matchReviewFilePath,
  type FlatReviewEntry,
} from "./FlatReviewFilesView";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  gitStatusFileNameClass,
  gitStatusLabel,
  isTestFilePath,
  KbdChip,
  LineBar,
  LineCounts,
} from "./ReviewVisuals";
import { startColumnDrag } from "./column-drag";
import { useRepoReorder } from "./use-repo-reorder";
import { useWorkbenchLayout } from "./use-workbench-layout";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCloudDownload,
  IconCloudUpload,
  IconCopy,
  IconFileDiff,
  IconFolderTree,
  IconGitBranch,
  IconGitBranchPlus,
  IconGitCommit,
  IconHistory,
  IconJumpToSource,
  IconList,
  IconMaximize,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconUndo,
  IconX,
} from "./Icons";
import { SimpleDiffPre } from "./SimpleDiffPre";
import { highlightContainerClass, highlightSimpleDiffLines } from "./syntax-highlight";
import {
  computeMinimalRevealDelta,
  reorderInlineExpanded,
  reviewFileKey,
  syncWidthChange,
  type ReviewTarget as SelectedTarget,
} from "./review-pane-sync";
import {
  buildContextMenuModel,
  clampMenuPosition,
  collectMarqueeHitKeys,
  collectVisibleSelectableItems,
  computeAutoScrollStep,
  computeMarqueeSelection,
  EMPTY_REVIEW_SELECTION,
  hasExceededDragThreshold,
  isMultiSelectModifier,
  nextMenuItemIndex,
  normalizeMarqueeRect,
  pruneRowSelection,
  removeRowSelectionKeys,
  resolveContextMenuTargets,
  REVIEW_ESCAPE_OVERLAY_SELECTOR,
  selectRangeSelection,
  shouldConsumeReviewEscape,
  summarizeDeleteConfirmation,
  summarizeDiscardConfirmation,
  toggleRowSelection,
  type NormalizedRect,
  type ReviewContextMenuModel,
  type ReviewSelectableItem,
  type ReviewSelectionState,
} from "./review-selection";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const isModClick = (event: { metaKey?: boolean; ctrlKey?: boolean }): boolean =>
  IS_MAC ? Boolean(event.metaKey) : Boolean(event.ctrlKey);

export interface ReviewPaneProps {
  tab: TabState;
  fullscreen: boolean;
  onRequestFullscreen?: () => void;
  taskReveal?: import("../app-store").ReviewRevealRequest;
}

type LiveReviewScope = "session" | "all";

type GitDialog =
  | { kind: "create"; repo?: RepoSummary; name?: string }
  | { kind: "merge" | "pull"; repo: RepoSummary }
  | { kind: "history"; repo: RepoSummary; initialHash?: string | null }
  | {
      kind: "push";
      repo: RepoSummary;
      commit?: {
        paths: string[];
        message: string;
        reviewedSnapshot?: PreCommitReviewedSnapshot;
        mixedCount?: number;
      };
    };

const EMPTY_TURNS: TurnRecord[] = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];

/** Per-tab memory of the user's last manually chosen Review scope (顺位 7). */
const tabLastScopeMemory = new Map<string, LiveReviewScope>();

export interface UnifiedRepoFile {
  path: string;
  file: RepoFileChange;
  hasStaged: boolean;
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
  additions: number | null;
  deletions: number | null;
  loadDiff?: () => Promise<GitFileDiff | null>;
  loadDiffKey?: string;
  fallbackContextSource?: GitDiffContextSource | null;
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
    unpushedCommits: 0,
    hasHead: false,
    staged: [],
    unstaged: [],
    totalChanged: 0,
    additions: 0,
    deletions: 0,
    error: null,
  };
}

const MIN_DIFF_WIDTH = 360;
const SESSION_DIFF_PREVIEW_LINES = 80;

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}


function sumNullableCounts(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

export function mergeRepoFiles(repo: RepoSummary): UnifiedRepoFile[] {
  const byPath = new Map<string, UnifiedRepoFile>();

  for (const stagedFile of repo.staged) {
    byPath.set(stagedFile.path, {
      path: stagedFile.path,
      file: stagedFile,
      hasStaged: true,
      stagedFile,
      unstagedFile: null,
      additions: stagedFile.additions,
      deletions: stagedFile.deletions,
    });
  }

  for (const unstagedFile of repo.unstaged) {
    const existing = byPath.get(unstagedFile.path);
    if (existing) {
      byPath.set(unstagedFile.path, {
        path: unstagedFile.path,
        file:
          existing.file.status === "added" && unstagedFile.status === "modified"
            ? { ...unstagedFile, status: "added" }
            : unstagedFile,
        hasStaged: true,
        stagedFile: existing.stagedFile ?? existing.file,
        unstagedFile,
        additions: sumNullableCounts(existing.additions, unstagedFile.additions),
        deletions: sumNullableCounts(existing.deletions, unstagedFile.deletions),
      });
    } else {
      byPath.set(unstagedFile.path, {
        path: unstagedFile.path,
        file: unstagedFile,
        hasStaged: false,
        stagedFile: null,
        unstagedFile,
        additions: unstagedFile.additions,
        deletions: unstagedFile.deletions,
      });
    }
  }

  const merged = [...byPath.values()];
  const tracked: UnifiedRepoFile[] = [];
  const untracked: UnifiedRepoFile[] = [];
  for (const item of merged) {
    if (item.file.status === "untracked") {
      untracked.push(item);
    } else {
      tracked.push(item);
    }
  }
  return [...tracked, ...untracked];
}

function ReviewCheckbox({
  checked,
  indeterminate = false,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <label
      className="-m-1 inline-flex shrink-0 cursor-pointer p-1"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <input
        ref={ref}
        type="checkbox"
        checked={checked}
        onChange={onChange}
        aria-label={label}
        aria-checked={indeterminate ? "mixed" : checked}
      />
    </label>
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
  const hlClassName = useMemo(() => highlightContainerClass({ filePath }), [filePath]);
  const highlighted = useMemo(
    () => highlightSimpleDiffLines(visible, filePath),
    [visible, filePath],
  );

  return (
    <div className={index > 0 ? "min-w-0 border-t border-line pt-2" : "min-w-0"}>
      {(total > 1 || op.toolName === "Write" || isPending) && (
        <div className="mb-1.5 flex items-center justify-between gap-2 text-ui-xs text-muted">
          <div className="flex items-center gap-1.5">
            <span className="rounded-[4px] bg-surface px-1.5 py-px font-mono font-medium text-ink">
              {op.toolName}
            </span>
            {total > 1 && <span className="tabular-nums">#{index + 1}</span>}
            {isPending && (
              <span className="inline-flex items-center gap-1 text-blue">
                <span className="spinner !h-2 !w-2 !border-blue !border-t-transparent" />
                <span>{msg("执行中")}</span>
              </span>
            )}
          </div>
          <LineCounts additions={op.added} deletions={op.removed} />
        </div>
      )}

      {visible.length === 0 ? (
        <div className="text-ui-sm text-subtle">
          {isPending ? msg("正在生成改动内容…") : msg("工具未提供行级补丁")}
        </div>
      ) : (
        <SimpleDiffPre
          lines={visible}
          highlighted={highlighted}
          className={`${hlClassName} max-h-72 rounded-[8px] bg-code-block shadow-[inset_0_0_0_1px_var(--line)]`}
          contentClassName="py-1.5"
        />
      )}

      {truncated && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-1.5 text-ui-xs text-muted transition-colors hover:text-ink"
        >
          {msg("显示全部（{count} 行）", { count: op.lines.length })}
        </button>
      )}
    </div>
  );
}

export function SessionChangesView({
  files,
  onJumpToFile,
  reveal,
}: {
  files: ChangedFileSummary[];
  onJumpToFile: (path: string, newTab?: boolean) => void;
  reveal?: { path: string; seq: number } | null;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const lastReveal = useRef(0);

  useEffect(() => {
    if (!reveal?.path || reveal.seq === lastReveal.current) return;
    const path = matchReviewFilePath(reveal.path, files.map((file) => ({
      key: file.filePath,
      paths: [file.filePath, file.relPath],
    })));
    if (!path) return;
    setExpanded((prev) => ({ ...prev, [path]: true }));
    const frame = requestAnimationFrame(() => {
      lastReveal.current = reveal.seq;
      cardRefs.current[path]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [files, reveal]);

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
        <p className="text-ui text-muted">{msg("暂无已记录的文件编辑")}</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <span className="inline-flex items-center gap-2 text-ui-sm text-muted">
          <span className="tabular-nums">{msg("{count} 个文件", { count: files.length })}</span>
          <LineCounts additions={totals.added} deletions={totals.removed} />
        </span>
        {files.length > 1 && (
          <button
            type="button"
            onClick={toggleAll}
            className="rounded-md px-2 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {allExpanded ? msg("全部折叠") : msg("全部展开")}
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-2">
        {files.map((file, index) => {
          const open = isExpanded(file.filePath, index);
          const formatted = formatDisplayPath(file.relPath);
          const isTestFile = isTestFilePath(file.relPath || file.filePath);

          return (
            <div
              key={file.filePath}
              ref={(el) => {
                cardRefs.current[file.filePath] = el;
              }}
              className={open ? "helm-card my-1.5 shrink-0 overflow-hidden" : "shrink-0"}
            >
              <div
                data-test-file={isTestFile ? "true" : undefined}
                className={`group/scard flex items-center gap-1 rounded-md pr-1.5 transition-colors ${
                  isTestFile ? "review-row-test" : "hover:bg-hover"
                }`}
              >
                <button
                  type="button"
                  onClick={() => toggleFile(file.filePath, index)}
                  title={file.filePath}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
                >
                  <IconChevronRight
                    size={13}
                    className={`shrink-0 text-subtle transition-transform ${open ? "rotate-90" : ""}`}
                  />
                  <FileTypeBadge fileName={file.fileName} />
                  <span className="max-w-[60%] shrink-0 truncate text-ui font-medium text-ink-strong">
                    {formatted.fileName}
                  </span>
                  {formatted.compactDir ? (
                    <span className="min-w-0 flex-1 truncate text-ui-sm text-subtle" title={formatted.fullDir}>
                      {formatted.compactDir}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1" />
                  )}
                  {file.operations.length > 1 && (
                    <span className="shrink-0 rounded-[4px] bg-surface px-1 text-ui-xs tabular-nums text-muted">
                      ×{file.operations.length}
                    </span>
                  )}
                  {file.pending && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-blue-soft px-1.5 text-ui-xs font-medium text-blue">
                      <span className="spinner !h-2 !w-2 !border-blue !border-t-transparent" />
                      <span>{msg("修改中")}</span>
                    </span>
                  )}
                  <LineCounts additions={file.added} deletions={file.removed} className="shrink-0" />
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onJumpToFile(file.filePath, isModClick(event));
                  }}
                  title={msg("跳转到源文件")}
                  aria-label={msg("跳转到 {name}", { name: formatted.fileName })}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover/scard:opacity-100 focus-visible:opacity-100"
                >
                  <IconJumpToSource size={13} />
                </button>
              </div>

              {open && (
                <div className="flex min-w-0 flex-col gap-2 border-t border-line p-2">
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
      return { text: msg("手动"), className: "bg-blue-soft text-blue" };
    case "pre_restore":
      return { text: msg("恢复前备份"), className: "bg-warn-soft text-warn" };
    case "session_start":
      return { text: msg("会话开始"), className: "bg-surface text-muted" };
    case "turn_start":
    default:
      return { text: msg("轮次自动"), className: "bg-surface text-muted" };
  }
}

function RestorePreviewFileRow({
  workspaceRelPath,
  status,
  trailing,
}: {
  workspaceRelPath: string;
  status: TreeDiffStatus;
  trailing?: ReactNode;
}) {
  const fmt = formatDisplayPath(workspaceRelPath);
  const gitStatus = treeStatusToGitStatus(status);
  const isTestFile = isTestFilePath(workspaceRelPath);
  return (
    <div
      data-test-file={isTestFile ? "true" : undefined}
      title={`${workspaceRelPath} · ${gitStatusLabel(gitStatus)}`}
      className={`flex items-center gap-2 rounded-md px-1.5 py-1 ${
        isTestFile ? "review-row-test" : ""
      }`}
    >
      <FileTypeBadge fileName={workspaceRelPath} />
      <span
        className={`max-w-[55%] shrink-0 truncate text-ui-sm font-medium ${gitStatusFileNameClass(gitStatus)}`}
      >
        {fmt.fileName}
      </span>
      <span className="min-w-0 flex-1 truncate text-ui-xs text-subtle">{fmt.compactDir}</span>
      {trailing}
    </div>
  );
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
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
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
        if (confirmDeleteId) {
          setConfirmDeleteId(null);
        } else if (previewTarget) {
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
  }, [onClose, previewTarget, confirmDeleteId]);

  const handleCreate = async () => {
    if (!cwd || creating) return;
    setCreating(true);
    try {
      const cp = await useReviewStore
        .getState()
        .createManualCheckpoint(cwd, sessionKey, labelDraft.trim() || undefined);
      if (cp) {
        setLabelDraft("");
        showToast(msg("已创建检查点「{label}」", { label: displayCheckpointLabel(cp.label) }), "info");
      } else {
        showToast(msg("当前目录无法创建检查点（未检测到 Git 仓库）"), "warn");
      }
    } catch (err) {
      showToast(msg("创建检查点失败：{error}", { error: formatError(err) }), "error");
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
          result.preRestoreCheckpoint
            ? msg("已恢复 {count} 个文件，已自动保存恢复前备份", { count })
            : msg("已恢复 {count} 个文件", { count }),
          "info",
        );
        setPreviewTarget(null);
        setPreview(null);
        onRestored();
      } else {
        showToast(result.errorMessage || msg("恢复检查点失败"), "error");
      }
    } catch (err) {
      showToast(msg("恢复失败：{error}", { error: formatError(err) }), "error");
    } finally {
      setRestoring(false);
    }
  };

  const iconButton =
    "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink";

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={msg("会话检查点")}
      className="popover-panel absolute right-3 top-10 z-30 flex max-h-[72vh] w-[360px] max-w-[calc(100%-24px)] flex-col overflow-hidden"
    >
      {previewTarget ? (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPreviewTarget(null);
                  setPreview(null);
                  setPreviewError(null);
                }}
                aria-label={msg("返回检查点列表")}
                className={iconButton}
              >
                <IconArrowLeft size={13} />
              </button>
              <div className="min-w-0">
                <div className="truncate text-ui font-medium text-ink-strong">{msg("恢复预览")}</div>
                <div className="truncate text-ui-xs text-muted">{displayCheckpointLabel(previewTarget.label)}</div>
              </div>
            </div>
            <button type="button" onClick={onClose} aria-label={msg("关闭检查点面板")} className={iconButton}>
              <IconX size={13} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
            {previewLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-ui-sm text-muted">
                <span className="spinner !h-3.5 !w-3.5" />
                <span>{msg("正在计算恢复差异…")}</span>
              </div>
            ) : previewError ? (
              <div className="rounded-[8px] bg-danger-soft p-2.5 text-ui-sm text-danger">
                {msg("生成预览失败：{error}", { error: previewError })}
              </div>
            ) : !preview || preview.allFiles.length === 0 ? (
              <div className="py-8 text-center text-ui-sm text-muted">
                {msg("当前工作区与该检查点一致，无需恢复。")}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {/* Section 1: Later AI turns */}
                <div>
                  <div className="mb-1 flex items-center justify-between text-ui-sm font-medium text-ink-strong">
                    <span>{msg("后续 AI 修改的文件")}</span>
                    <span className="text-ui-xs tabular-nums text-muted">
                      {preview.aiTurnFiles.length}
                    </span>
                  </div>
                  {preview.aiTurnFiles.length === 0 ? (
                    <div className="rounded-md bg-surface px-2.5 py-1.5 text-ui-xs text-subtle">
                      {msg("无后续 AI 轮次修改")}
                    </div>
                  ) : (
                    <div className="flex flex-col rounded-[8px] bg-surface p-1">
                      {preview.aiTurnFiles.map((file) => (
                        <RestorePreviewFileRow
                          key={`ai-${file.repoRelPath}-${file.path}`}
                          workspaceRelPath={file.workspaceRelPath}
                          status={file.status}
                          trailing={
                            file.laterTurns.length > 0 ? (
                              <span className="shrink-0 text-ui-xs text-subtle">
                                {msg("第 {turn} 轮", {
                                  turn: file.laterTurns[file.laterTurns.length - 1].turnIndex + 1,
                                })}
                              </span>
                            ) : null
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 2: Outside turns (manual edits) */}
                <div>
                  <div className="mb-1 flex items-center justify-between text-ui-sm font-medium text-warn">
                    <span className="inline-flex items-center gap-1">
                      <IconAlertTriangle size={12} />
                      <span>{msg("轮次外修改（可能为手动编辑）")}</span>
                    </span>
                    <span className="text-ui-xs tabular-nums">
                      {preview.outsideTurnFiles.length}
                    </span>
                  </div>
                  {preview.outsideTurnFiles.length === 0 ? (
                    <div className="rounded-md bg-surface px-2.5 py-1.5 text-ui-xs text-subtle">
                      {msg("未检测到轮次外手动修改")}
                    </div>
                  ) : (
                    <div className="flex flex-col rounded-[8px] bg-warn-soft p-1">
                      {preview.outsideTurnFiles.map((file) => (
                        <RestorePreviewFileRow
                          key={`out-${file.repoRelPath}-${file.path}`}
                          workspaceRelPath={file.workspaceRelPath}
                          status={file.status}
                        />
                      ))}
                    </div>
                  )}
                </div>

                {preview.outsideTurnFiles.length > 0 && preview.aiTurnFiles.length > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 rounded-md bg-surface px-2 py-1.5 text-ui-sm text-ink">
                    <input
                      type="checkbox"
                      checked={onlyAiFiles}
                      onChange={() => setOnlyAiFiles((v) => !v)}
                      aria-label={msg("仅恢复后续 AI 修改")}
                    />
                    <span>{msg("仅恢复后续 AI 修改（保留轮次外编辑）")}</span>
                  </label>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-3 py-2">
            <span className="truncate text-ui-xs text-subtle">{msg("恢复前将自动保存备份检查点")}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={restoring}
                onClick={() => {
                  setPreviewTarget(null);
                  setPreview(null);
                }}
                className="inline-flex h-7 items-center rounded-md px-2.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {msg("取消")}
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
                className="inline-flex h-7 items-center gap-1 rounded-md bg-danger-soft px-2.5 text-ui-sm font-medium text-danger transition-opacity hover:opacity-85 disabled:opacity-50"
              >
                {restoring ? msg("恢复中…") : msg("确认恢复")}
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
            <div className="flex items-center gap-1.5 text-ui font-medium text-ink-strong">
              <IconHistory size={13.5} className="text-muted" />
              <span>{msg("会话检查点")}</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!cwd || creating}
                onClick={() => void handleCreate()}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-ui-sm font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
              >
                <IconPlus size={12} />
                <span>{creating ? msg("保存中…") : msg("新建检查点")}</span>
              </button>
              <button type="button" onClick={onClose} aria-label={msg("关闭检查点面板")} className={iconButton}>
                <IconX size={13} />
              </button>
            </div>
          </div>

          <div className="shrink-0 border-b border-line px-3 py-2">
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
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
              placeholder={msg("可选名称，回车立即保存检查点…")}
              className="h-7 w-full rounded-[8px] bg-surface px-2.5 text-ui-sm text-ink shadow-[inset_0_0_0_1px_var(--line-default)] placeholder:text-subtle focus:shadow-[inset_0_0_0_1px_var(--line-strong)] focus:outline-none"
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {checkpoints.length === 0 ? (
              <div className="px-3 py-6 text-center text-ui-sm text-muted">
                {msg("暂无检查点。每轮对话开始会自动记录，也可随时手动创建。")}
              </div>
            ) : (
              <div className="flex flex-col gap-px">
                {checkpoints.map((cp) => {
                  const badge = checkpointKindLabel(cp.kind);
                  const canDelete = cp.kind === "manual" || cp.kind === "pre_restore";
                  return (
                    <div
                      key={cp.id}
                      className="group/cp flex items-center gap-2 rounded-[8px] px-2 py-1.5 transition-colors hover:bg-hover"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded-[4px] px-1 text-ui-xs font-medium ${badge.className}`}
                          >
                            {badge.text}
                          </span>
                          <span title={displayCheckpointLabel(cp.label)} className="min-w-0 truncate text-ui text-ink">
                            {displayCheckpointLabel(cp.label)}
                          </span>
                        </div>
                        <div className="mt-0.5 text-ui-xs tabular-nums text-subtle">
                          {formatClock(cp.createdAtMs)}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {canDelete && confirmDeleteId === cp.id ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                useReviewStore.getState().deleteCheckpoint(sessionKey, cp.id);
                                setConfirmDeleteId(null);
                              }}
                              className="inline-flex h-6 items-center rounded-md bg-danger-soft px-2 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/20"
                            >
                              {msg("确认删除")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="inline-flex h-6 items-center rounded-md px-1.5 text-ui-xs text-muted transition-colors hover:bg-active hover:text-ink"
                            >
                              {msg("取消")}
                            </button>
                          </>
                        ) : (
                          <>
                            {canDelete && (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(cp.id)}
                                title={msg("删除检查点")}
                                aria-label={msg("删除 {label}", { label: displayCheckpointLabel(cp.label) })}
                                className="flex h-6 w-6 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-active hover:text-danger group-hover/cp:opacity-100 focus-visible:opacity-100"
                              >
                                <IconTrash size={11.5} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                void handleOpenPreview(cp);
                              }}
                              className="inline-flex h-6 items-center rounded-md px-2 text-ui-sm font-medium text-muted transition-colors hover:bg-active hover:text-ink-strong"
                            >
                              {msg("恢复")}
                            </button>
                          </>
                        )}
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

function ReviewContextMenu({
  anchorX,
  anchorY,
  model,
  rootEl,
  scrollEl,
  triggerEl,
  onClose,
  onViewDiff,
  onJumpToSource,
  onCopyPaths,
  onToggleCommit,
  onRequestDiscard,
  onRequestDelete,
}: {
  anchorX: number;
  anchorY: number;
  model: ReviewContextMenuModel;
  rootEl: HTMLElement | null;
  scrollEl: HTMLElement | null;
  triggerEl: HTMLElement | null;
  onClose: (restoreFocus?: boolean) => void;
  onViewDiff: (item: ReviewSelectableItem) => void;
  onJumpToSource: (item: ReviewSelectableItem, newTab?: boolean) => void;
  onCopyPaths: (items: ReviewSelectableItem[]) => void;
  onToggleCommit: (items: ReviewSelectableItem[], check: boolean) => void;
  onRequestDiscard: (items: ReviewSelectableItem[]) => void;
  onRequestDelete: (items: ReviewSelectableItem[]) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: anchorX,
    top: anchorY,
    ready: false,
  });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clamped = clampMenuPosition(
      anchorX,
      anchorY,
      rect.width,
      rect.height,
      window.innerWidth,
      window.innerHeight,
    );
    setPos({ left: clamped.left, top: clamped.top, ready: true });
    el.focus({ preventScroll: true });
  }, [anchorX, anchorY, model.mode, model.targets.length]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldConsumeReviewEscape(event, rootEl, { allowEditable: true })) return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      triggerEl?.focus?.();
    };
    const onDismiss = () => onClose(false);

    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    scrollEl?.addEventListener("scroll", onDismiss, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
      scrollEl?.removeEventListener("scroll", onDismiss);
    };
  }, [onClose, rootEl, scrollEl, triggerEl]);

  const itemClass =
    "flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none";
  const dangerItemClass =
    "flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-danger transition-colors hover:bg-danger-soft focus-visible:bg-danger-soft focus-visible:outline-none";

  const single = model.mode === "single" ? model.targets[0] : null;
  const hasMiddleSection = model.commitTargets.length > 0 || model.discardTargets.length > 0;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={msg("文件操作菜单")}
      style={{
        left: pos.left,
        top: pos.top,
        opacity: pos.ready ? 1 : 0,
      }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        const buttons = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
        ];
        if (buttons.length === 0) return;
        const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const nextIndex = nextMenuItemIndex(currentIndex, buttons.length, event.key);
        if (nextIndex === null) return;
        event.preventDefault();
        buttons[nextIndex]?.focus();
      }}
      className="popover-panel fixed z-50 flex min-w-[196px] max-w-[260px] flex-col gap-0.5 p-1 outline-none"
    >
      {single ? (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose(false);
              onViewDiff(single);
            }}
            className={itemClass}
          >
            <IconFileDiff size={13.5} className="text-muted" />
            <span>{msg("查看 Diff")}</span>
          </button>

          {model.canJumpToSource && (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                onClose(false);
                onJumpToSource(single, isModClick(event));
              }}
              className={itemClass}
            >
              <IconJumpToSource size={13.5} className="text-muted" />
              <span>{msg("跳转到源文件")}</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose(false);
              onCopyPaths([single]);
            }}
            className={itemClass}
          >
            <IconCopy size={13.5} className="text-muted" />
            <span>{msg("复制路径")}</span>
          </button>

          {hasMiddleSection && <div role="separator" className="my-0.5 h-px bg-line" />}

          {model.commitTargets.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose(false);
                onToggleCommit(model.commitTargets, !model.allCommitChecked);
              }}
              className={itemClass}
            >
              <IconCheck size={13.5} className="text-muted" />
              <span>{model.allCommitChecked ? msg("取消勾选提交") : msg("勾选提交")}</span>
            </button>
          )}

          {model.discardTargets.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose(false);
                onRequestDiscard(model.discardTargets);
              }}
              className={itemClass}
            >
              <IconUndo size={13.5} className="text-muted" />
              <span>{msg("还原改动")}</span>
            </button>
          )}

          {model.deleteTargets.length > 0 && (
            <>
              <div role="separator" className="my-0.5 h-px bg-line" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose(false);
                  onRequestDelete(model.deleteTargets);
                }}
                className={dangerItemClass}
              >
                <IconTrash size={13.5} />
                <span>{msg("删除文件")}</span>
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <div className="px-2.5 py-1 text-ui-xs font-medium text-subtle">
            {msg("已选 {count} 个文件", { count: model.targets.length })}
          </div>

          {model.commitTargets.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose(false);
                onToggleCommit(model.commitTargets, !model.allCommitChecked);
              }}
              className={itemClass}
            >
              <IconCheck size={13.5} className="text-muted" />
              <span>
                {model.allCommitChecked
                  ? msg("取消勾选提交 ({count})", { count: model.commitTargets.length })
                  : msg("勾选提交 ({count})", { count: model.commitTargets.length })}
              </span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose(false);
              onCopyPaths(model.targets);
            }}
            className={itemClass}
          >
            <IconCopy size={13.5} className="text-muted" />
            <span>{msg("复制全部路径")}</span>
          </button>

          {model.discardTargets.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose(false);
                onRequestDiscard(model.discardTargets);
              }}
              className={itemClass}
            >
              <IconUndo size={13.5} className="text-muted" />
              <span>{msg("还原改动 ({count})", { count: model.discardTargets.length })}</span>
            </button>
          )}

          {model.deleteTargets.length > 0 && (
            <>
              <div role="separator" className="my-0.5 h-px bg-line" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose(false);
                  onRequestDelete(model.deleteTargets);
                }}
                className={dangerItemClass}
              >
                <IconTrash size={13.5} />
                <span>{msg("删除 {count} 个文件", { count: model.deleteTargets.length })}</span>
              </button>
            </>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}

function ReviewFileActionModal({
  kind,
  items,
  isMultiRepoWorkspace,
  busy,
  onClose,
  onConfirm,
}: {
  kind: "delete" | "discard";
  items: ReviewSelectableItem[];
  isMultiRepoWorkspace: boolean;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const deleteSummary = useMemo(
    () => (kind === "delete" ? summarizeDeleteConfirmation(items, isMultiRepoWorkspace) : null),
    [kind, items, isMultiRepoWorkspace],
  );
  const discardSummary = useMemo(
    () => (kind === "discard" ? summarizeDiscardConfirmation(items, isMultiRepoWorkspace) : null),
    [kind, items, isMultiRepoWorkspace],
  );

  const title =
    kind === "delete"
      ? items.length === 1
        ? msg("删除文件")
        : msg("删除 {count} 个文件", { count: items.length })
      : items.length === 1
        ? msg("还原改动")
        : msg("还原 {count} 个文件的改动", { count: items.length });

  const description = useMemo(() => {
    if (deleteSummary) {
      if (deleteSummary.riskKind === "untracked_only") {
        return deleteSummary.totalCount === 1
          ? msg("该未跟踪文件将从磁盘永久删除，操作不可撤销。")
          : msg("这些未跟踪文件将从磁盘永久删除，操作不可撤销。");
      }
      if (deleteSummary.riskKind === "tracked_only") {
        return deleteSummary.totalCount === 1
          ? msg("该已跟踪文件将从磁盘删除（在 Git 中变为已删除变更，可通过 Git 还原）。")
          : msg("这些已跟踪文件将从磁盘删除（在 Git 中变为已删除变更，可通过 Git 还原）。");
      }
      return msg(
        "其中 {untrackedCount} 个未跟踪文件永久删除后不可撤销；{trackedCount} 个已跟踪文件删除后可通过 Git 还原。",
        {
          untrackedCount: deleteSummary.untrackedCount,
          trackedCount: deleteSummary.trackedCount,
        },
      );
    }
    if (discardSummary) {
      if (discardSummary.partialStagedCount > 0) {
        return msg("未暂存改动将被还原，已暂存部分将保留。");
      }
      return discardSummary.totalCount === 1
        ? msg("该文件的未暂存改动将被还原，操作不可撤销。")
        : msg("这些文件的未暂存改动将被还原，操作不可撤销。");
    }
    return "";
  }, [deleteSummary, discardSummary]);

  const groups = deleteSummary?.groups ?? discardSummary?.groups ?? [];
  const showRepoGroups = deleteSummary?.showRepoGroups ?? discardSummary?.showRepoGroups ?? false;

  const renderItemRow = (item: ReviewSelectableItem) => {
    const fmt = formatDisplayPath(item.path);
    const isUntracked = item.status === "untracked";
    const isPartialStaged = item.hasStaged && item.hasUnstaged;
    return (
      <div
        key={item.key}
        title={item.workspaceRelPath}
        className="flex items-center gap-2 rounded-md px-2 py-1"
      >
        <FileTypeBadge fileName={item.path} />
        <span
          className={`max-w-[55%] shrink-0 truncate text-ui-sm font-medium ${gitStatusFileNameClass(item.status)}`}
        >
          {fmt.fileName}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui-xs text-subtle" title={fmt.fullDir}>
          {fmt.compactDir}
        </span>
        {kind === "delete" ? (
          <span
            className={`shrink-0 rounded-[4px] px-1.5 py-px text-ui-xs font-medium ${
              isUntracked ? "bg-warn-soft text-warn" : "bg-surface-2 text-muted"
            }`}
          >
            {isUntracked ? msg("未跟踪") : msg("已跟踪")}
          </span>
        ) : isPartialStaged ? (
          <span className="shrink-0 rounded-[4px] bg-blue-soft px-1.5 py-px text-ui-xs font-medium text-blue">
            {msg("部分暂存")}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <GitModal
      title={title}
      icon={
        kind === "delete" ? (
          <IconTrash size={15} className="shrink-0 text-danger" />
        ) : (
          <IconUndo size={15} className="shrink-0 text-warn" />
        )
      }
      width={440}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            data-autofocus=""
            disabled={busy}
            onClick={onClose}
            className="rounded-[9px] border border-line bg-surface-2 px-3.5 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
          >
            {msg("取消")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-[9px] bg-danger px-3.5 py-1.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {busy && <span className="spinner !h-3 !w-3 !border-white !border-t-transparent" />}
            <span>
              {kind === "delete"
                ? busy
                  ? msg("删除中…")
                  : msg("确认删除")
                : busy
                  ? msg("还原中…")
                  : msg("确认还原")}
            </span>
          </button>
        </>
      }
    >
      <p className="text-[13px] leading-[1.6] text-muted">{description}</p>
      <div className="max-h-56 overflow-y-auto rounded-[10px] border border-line bg-surface p-1.5">
        {showRepoGroups ? (
          <div className="flex flex-col gap-2">
            {groups.map((group) => (
              <div key={group.repoRelPath}>
                <div className="mb-0.5 flex items-center justify-between gap-2 px-2 py-0.5 text-ui-xs font-medium text-muted">
                  <span className="min-w-0 truncate">{group.repoName}</span>
                  <span className="shrink-0 tabular-nums text-subtle">{group.items.length}</span>
                </div>
                <div className="flex flex-col gap-px">{group.items.map(renderItemRow)}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-px">{items.map(renderItemRow)}</div>
        )}
      </div>
    </GitModal>
  );
}

function FileChangeRow({
  itemKey,
  item,
  hasDraft,
  isWide,
  focused,
  rowSelected,
  diffOpen,
  expanded,
  checked,
  readStatus,
  latestTurn,
  readOnly,
  onRowClick,
  onRowContextMenu,
  onOpenDiff,
  onJumpToFile,
  onToggleCheck,
  onJumpToTurn,
  children,
}: {
  itemKey: string;
  item: UnifiedRepoFile;
  hasDraft: boolean;
  isWide: boolean;
  focused: boolean;
  rowSelected: boolean;
  diffOpen: boolean;
  expanded: boolean;
  checked: boolean;
  readStatus: FileReadStatus;
  latestTurn?: TurnAttribution | null;
  readOnly?: boolean;
  /** Row click handler (plain click opens/toggles diff; Cmd/Shift updates multi-selection). */
  onRowClick: (event: ReactMouseEvent) => void;
  /** Custom Helm context menu trigger. */
  onRowContextMenu: (event: ReactMouseEvent) => void;
  /** Open the full-pane diff (double click / Enter / 独立查看). */
  onOpenDiff: () => void;
  onJumpToFile: (newTab?: boolean) => void;
  onToggleCheck: () => void;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
  children?: ReactNode;
}) {
  const { file, hasStaged, additions, deletions } = item;
  const formatted = useMemo(() => formatDisplayPath(file.path), [file.path]);
  const isDeleted = file.status === "deleted";
  const isRead = readStatus === "read";
  const isUpdated = readStatus === "stale_updated";
  const isTestFile = useMemo(
    () => isTestFilePath(file.workspaceRelPath || file.path),
    [file.workspaceRelPath, file.path],
  );
  const fileNameColor = gitStatusFileNameClass(file.status);
  const [copiedPath, setCopiedPath] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyPath = async () => {
    const targetPath = file.workspaceRelPath || file.path;
    const copied = await writeClipboardText(targetPath);
    if (copied) {
      setCopiedPath(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedPath(false), 1400);
      useApp.getState().showToast(msg("已复制 {path}", { path: targetPath }), "info");
    } else {
      useApp.getState().showToast(msg("复制路径失败"), "error");
    }
  };

  const handleClick = (event: ReactMouseEvent) => {
    // The second click of a plain double click is handled by `onDoubleClick`, while rapid
    // Cmd/Ctrl or Shift clicks must still toggle/extend selection without dropping clicks.
    if (event.detail > 1 && !isMultiSelectModifier(event, IS_MAC) && !event.shiftKey) return;
    onRowClick(event);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (isMultiSelectModifier(event, IS_MAC) || event.shiftKey) return;
    if (!isWide) onOpenDiff();
  };

  const quickAction =
    "flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-active hover:text-ink";

  return (
    <div data-review-item-key={itemKey} className={expanded ? "helm-card my-1.5 overflow-hidden" : ""}>
      <div
        data-review-row-container=""
        data-test-file={isTestFile ? "true" : undefined}
        data-row-selected={rowSelected ? "true" : undefined}
        data-active={diffOpen && !expanded ? "true" : undefined}
        data-focused={focused && !diffOpen && !expanded ? "true" : undefined}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={onRowContextMenu}
        className={`group/frow flex h-[32px] cursor-pointer items-center gap-2 pl-2 pr-1.5 transition-colors ${
          expanded
            ? rowSelected
              ? "rounded-none border-b border-line bg-blue-soft/75 ring-1 ring-inset ring-blue/35 text-ink-strong"
              : isTestFile
                ? "rounded-none border-b border-line review-row-test"
                : "rounded-none border-b border-line bg-surface-2 hover:bg-hover/70"
            : rowSelected
              ? "rounded-md bg-blue-soft/75 ring-1 ring-inset ring-blue/35 text-ink-strong"
              : isTestFile
                ? "rounded-md review-row-test"
                : diffOpen
                  ? "rounded-md bg-active text-ink-strong"
                  : focused
                    ? "rounded-md bg-hover"
                    : "rounded-md hover:bg-hover"
        }`}
      >
        {!readOnly && (
          <ReviewCheckbox
            checked={checked}
            onChange={onToggleCheck}
            label={msg("选择提交 {path}", { path: file.path })}
          />
        )}

        <button
          type="button"
          data-review-row=""
          onClick={(event) => {
            event.stopPropagation();
            handleClick(event);
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
            handleDoubleClick(event);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onOpenDiff();
            }
          }}
          aria-expanded={isWide ? undefined : expanded}
          title={`${file.workspaceRelPath || file.path} · ${gitStatusLabel(file.status)}`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none"
        >
          {!isWide && (
            <IconChevronRight
              size={12}
              className={`-mx-0.5 shrink-0 text-subtle transition-transform duration-150 ${
                expanded ? "rotate-90" : ""
              }`}
            />
          )}
          <FileTypeBadge fileName={file.path} />
          <span
            className={`flex min-w-0 flex-1 items-baseline gap-1.5 transition-opacity ${
              isRead && !expanded ? "opacity-55 group-hover/frow:opacity-90" : ""
            }`}
          >
            <span className={`max-w-[70%] shrink-0 truncate text-ui font-medium ${fileNameColor}`}>
              {formatted.fileName}
            </span>
            {formatted.compactDir && (
              <span className="min-w-0 flex-1 truncate text-ui-sm text-subtle" title={formatted.fullDir}>
                {formatted.compactDir}
              </span>
            )}
          </span>
          {hasDraft && (
            <span title={msg("未保存")} aria-label={msg("未保存")} className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue" />
          )}
          {item.stagedFile && item.unstagedFile ? (
            <span
              title={msg("同时包含已暂存与未暂存改动，打开对比后可切换查看")}
              className="shrink-0 rounded-[4px] bg-blue-soft px-1 text-ui-xs text-blue"
            >
              {msg("部分暂存")}
            </span>
          ) : hasStaged ? (
            <span className="shrink-0 rounded-[4px] bg-ok-soft px-1 text-ui-xs text-ok">{msg("已暂存")}</span>
          ) : null}
          {isUpdated && (
            <span className="shrink-0 rounded-[4px] bg-warn-soft px-1 text-ui-xs text-warn">{msg("已更新")}</span>
          )}
        </button>

        {latestTurn && onJumpToTurn && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onJumpToTurn(latestTurn);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            title={
              latestTurn.promptPreview
                ? msg("第 {turn} 轮：{preview}（点击跳回对话）", {
                    turn: latestTurn.turnIndex + 1,
                    preview: latestTurn.promptPreview,
                  })
                : msg("跳回第 {turn} 轮", { turn: latestTurn.turnIndex + 1 })
            }
            className={`h-5 shrink-0 items-center rounded px-1 text-ui-xs text-subtle transition-colors hover:bg-active hover:text-ink group-hover/frow:hidden group-focus-within/frow:hidden ${
              expanded ? "hidden" : "inline-flex"
            }`}
          >
            {msg("第 {turn} 轮快照", { turn: latestTurn.turnIndex + 1 })}
          </button>
        )}

        {/* Quick actions sit left of the counts, so revealing them never shifts the counts. */}
        <div
          className={`shrink-0 items-center gap-0.5 ${
            expanded ? "flex" : "hidden group-hover/frow:flex group-focus-within/frow:flex"
          }`}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {!isDeleted && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onJumpToFile(isModClick(e));
              }}
              title={msg("跳转到源文件")}
              aria-label={msg("跳转到 {name}", { name: formatted.fileName })}
              className={quickAction}
            >
              <IconJumpToSource size={12} />
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void handleCopyPath();
            }}
            title={copiedPath ? msg("已复制路径") : msg("复制文件路径")}
            aria-label={msg("复制 {name} 路径", { name: formatted.fileName })}
            className={quickAction}
          >
            {copiedPath ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={11.5} />}
          </button>
          {!isWide && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDiff();
              }}
              title={msg("独立查看完整 Diff")}
              aria-label={msg("独立查看 {name} Diff", { name: formatted.fileName })}
              className={quickAction}
            >
              <IconMaximize size={11.5} />
            </button>
          )}
        </div>

        {(additions !== null || deletions !== null) && (
          <span className="flex shrink-0 items-center gap-1.5">
            <LineCounts additions={additions} deletions={deletions} />
            <span className="hidden @[300px]:inline-flex">
              <LineBar additions={additions} deletions={deletions} />
            </span>
          </span>
        )}
      </div>

      {expanded && children}
    </div>
  );
}

export function ReviewPane({ tab, fullscreen, onRequestFullscreen, taskReveal }: ReviewPaneProps) {
  const language = useUiLanguage();
  const commitHarness = useApp((s) => commitRuntime(s.settings.commitHarness, tab.harness));
  const unavailableReason = useApp((s) => commitUnavailableReason(s, commitHarness));
  const canLaunch = !unavailableReason;
  const reviewListWidth = useApp((s) => s.workspace.reviewListWidth);
  const reviewViewMode = useApp((s) => s.settings.reviewViewMode);
  const reviewRevealRequest = useApp((s) => taskReveal ?? s.rightPanels[tab.id]?.reviewRevealRequest ?? null);
  const {
    showToast,
    setReviewListWidth,
    openFileInWorkbench,
    jumpToChatTurn,
    updateSettings,
  } = useApp.getState();

  // Commit drafts and generations live outside this pane (`src/git/commit-gen.ts`), so collapsing
  // the workbench or switching workbench tabs neither cancels a generation nor loses its result.
  const commitDrafts = useCommitDrafts(tab.id);
  const commitGenBaselines = useCommitGenBaselines(tab.id);
  const commitGenTasks = useCommitGenTasks(tab.id);
  const focusRequest = useCommitFocusRequest(tab.id);

  useEffect(() => {
    if (tab.cwd) hydrateCommitDrafts(tab.id, tab.cwd);
  }, [tab.id, tab.cwd]);

  const sessionKey = resolveSessionKey(tab);
  const sessionTurns = useReviewStore((s) => s.turnsBySession[sessionKey]) ?? EMPTY_TURNS;
  const explicitCheckpoints =
    useReviewStore((s) => s.checkpointsBySession[sessionKey]) ?? EMPTY_CHECKPOINTS;
  const readEntriesMap = useReviewStore((s) => s.readProgressBySession[sessionKey]);
  const allCheckpoints = useMemo(
    () => listSessionCheckpoints(explicitCheckpoints, sessionTurns),
    [explicitCheckpoints, sessionTurns, language],
  );

  // Unified scope state (顺位 7 + 顺位 11 + 顺位 1):
  // - `activeTurnKey !== null` -> read-only historical turn snapshot ("第 N 轮")
  // - `activeTurnKey === null` -> live scope ("session" = 本会话, "all" = 全部改动)
  const [liveScope, setLiveScope] = useState<LiveReviewScope>(
    () => tabLastScopeMemory.get(tab.id) ?? "all",
  );
  const userChoseScopeRef = useRef(tabLastScopeMemory.has(tab.id));
  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(null);
  const [activeCommitView, setActiveCommitView] = useState<
    (OpenCommitInReviewPayload & { baseOid: string }) | null
  >(null);
  const [editGroupId, setEditGroupId] = useState<string | null>(null);
  const [turnMenuOpen, setTurnMenuOpen] = useState(false);
  const turnMenuRef = useRef<HTMLDivElement>(null);

  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [flatReveal, setFlatReveal] = useState<{ key: string; seq: number } | null>(null);
  const [sessionReveal, setSessionReveal] = useState<{ path: string; seq: number } | null>(null);
  const lastHandledRevealSeqRef = useRef(0);
  const [dragListWidth, setDragListWidth] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const layout = useWorkbenchLayout(rootRef);
  const isWide = layout === "wide";
  const listWidth = dragListWidth ?? reviewListWidth;

  const [snapshot, setSnapshot] = useState<WorkspaceGitSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [gitDialog, setGitDialog] = useState<GitDialog | null>(null);
  const [branchMenu, setBranchMenu] = useState<{ repo: RepoSummary; anchor: HTMLButtonElement } | null>(null);
  const [onlyChangedRepos, setOnlyChangedRepos] = useState(false);
  /** Narrow mode: ordered inline-expanded diff cards (`repoRelPath::path`, most recent last). */
  const [inlineExpandedOrder, setInlineExpandedOrder] = useState<string[]>([]);
  const inlineExpandedSet = useMemo(() => new Set(inlineExpandedOrder), [inlineExpandedOrder]);
  /** Repo targeted by the docked CommitBox; follows the repo the user last clicked or checked. */
  const [commitTargetRepo, setCommitTargetRepo] = useState<string | null>(null);
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({});
  const [collapsedUntrackedRepos, setCollapsedUntrackedRepos] = useState<Record<string, boolean>>({});
  const [commitSelection, setCommitSelection] = useState<ReadonlySet<string>>(() => new Set());

  const [focused, setFocused] = useState<SelectedTarget | null>(null);
  const [selected, setSelected] = useState<SelectedTarget | null>(null);
  const [widthReveal, setWidthReveal] = useState<{ key: string; seq: number } | null>(null);
  const suppressAutoPromoteRef = useRef(false);
  const prevIsWideRef = useRef<boolean | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const listContentRef = useRef<HTMLDivElement>(null);
  const [rowSelection, setRowSelection] = useState<ReviewSelectionState>(EMPTY_REVIEW_SELECTION);
  const rowSelectionRef = useRef(rowSelection);
  rowSelectionRef.current = rowSelection;
  const [marqueeRect, setMarqueeRect] = useState<NormalizedRect | null>(null);
  const [isMarqueeDragging, setIsMarqueeDragging] = useState(false);
  const suppressClickAfterMarqueeRef = useRef(false);
  const marqueeCleanupRef = useRef<(() => void) | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    targets: ReviewSelectableItem[];
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    kind: "delete" | "discard";
    items: ReviewSelectableItem[];
    triggerEl?: HTMLElement | null;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [commitDriftDialog, setCommitDriftDialog] = useState<{
    repo: RepoSummary;
    message: string;
    freshRepo: RepoSummary | null;
    drift: PreCommitDriftResult;
    mixedCount: number;
    overridePaths: string[];
  } | null>(null);
  const handleCloseContextMenu = useCallback(() => setContextMenu(null), []);
  const handleCloseConfirmDialog = useCallback(() => {
    if (confirmBusy) return;
    const restoreEl = confirmDialog?.triggerEl ?? null;
    setConfirmDialog(null);
    if (restoreEl?.isConnected) {
      window.requestAnimationFrame(() => restoreEl.focus());
    }
  }, [confirmBusy, confirmDialog]);

  const resetOpenDiffState = useCallback(() => {
    setSelected(null);
    setInlineExpandedOrder([]);
    setWidthReveal(null);
    suppressAutoPromoteRef.current = false;
  }, []);

  const [busyAction, setBusyAction] = useState<{
    repo: string;
    kind: "pull" | "commit";
  } | null>(null);
  const busyRepo = busyAction?.repo ?? null;
  const [commitErrors, setCommitErrors] = useState<Record<string, string>>({});
  const [pullErrors, setPullErrors] = useState<Record<string, string>>({});

  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const activeCwdRef = useRef(tab.cwd);
  activeCwdRef.current = tab.cwd;
  const commitTextareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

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
  const activeSessionTurns = useMemo(
    () => filterActiveSessionTurns(sessionTurns, tab.chat.items),
    [sessionTurns, tab.chat.items],
  );
  const rawSessionLedgerFiles = useMemo(
    () => aggregateSessionTurnFiles(activeSessionTurns),
    [activeSessionTurns],
  );
  const multiTurnNetSignature = useMemo(() => {
    const parts: string[] = [];
    for (const entry of rawSessionLedgerFiles) {
      if (entry.turnCount > 1 && entry.firstTurn.key !== entry.lastTurn.key) {
        parts.push(`${entry.key}:${entry.firstTurn.key}..${entry.lastTurn.key}`);
      }
    }
    return parts.join("|");
  }, [rawSessionLedgerFiles]);
  const [netLedgerState, setNetLedgerState] = useState<{
    signature: string;
    files: AggregatedSessionFile[];
  } | null>(null);
  useEffect(() => {
    if (!multiTurnNetSignature) {
      setNetLedgerState(null);
      return;
    }
    let cancelled = false;
    void resolveNetSessionFiles(rawSessionLedgerFiles).then((files) => {
      if (!cancelled) {
        setNetLedgerState({ signature: multiTurnNetSignature, files });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [multiTurnNetSignature, rawSessionLedgerFiles]);
  const sessionLedgerFiles =
    multiTurnNetSignature && netLedgerState?.signature === multiTurnNetSignature
      ? netLedgerState.files
      : rawSessionLedgerFiles;
  const hasActiveSessionLedger = activeSessionTurns.length > 0;
  const isCommitDiffView = activeCommitView !== null;
  const isSessionLedgerView =
    !isCommitDiffView &&
    !isHistoricalTurn &&
    liveScope === "session" &&
    !editGroupId &&
    (sessionLedgerFiles.length > 0 || hasActiveSessionLedger);
  const showSessionEdits =
    !isCommitDiffView && !isHistoricalTurn && liveScope === "session" && !isSessionLedgerView;
  const isTreeDiffView = isCommitDiffView || isHistoricalTurn || isSessionLedgerView;
  // Branch / push controls exist only in the live "全部" scope.
  const liveGitScope = !isTreeDiffView && !showSessionEdits && liveScope === "all";
  const aiBusy = useApp((s) =>
    Object.values(s.tabs).some(
      (t) => t.cwd === tab.cwd && (t.chat.status === "running" || t.chat.status === "starting"),
    ),
  );

  const handleSelectLiveScope = useCallback(
    (next: LiveReviewScope) => {
      userChoseScopeRef.current = true;
      tabLastScopeMemory.set(tab.id, next);
      if (next === liveScope && !activeTurnKey && !activeCommitView && !editGroupId) return;
      setActiveTurnKey(null);
      setActiveCommitView(null);
      setEditGroupId(null);
      setSessionReveal(null);
      setTurnMenuOpen(false);
      setLiveScope(next);
      resetOpenDiffState();
    },
    [tab.id, liveScope, activeTurnKey, activeCommitView, editGroupId, resetOpenDiffState],
  );

  const handleExitHistoricalTurn = useCallback(() => {
    setActiveTurnKey(null);
    setTurnMenuOpen(false);
    resetOpenDiffState();
  }, [resetOpenDiffState]);

  const handleExitCommitView = useCallback(() => {
    setActiveCommitView(null);
    resetOpenDiffState();
  }, [resetOpenDiffState]);

  const handleOpenCommitInReview = useCallback(
    (payload: OpenCommitInReviewPayload) => {
      const baseOid = resolveCommitDiffBase(payload.commit);
      setActiveTurnKey(null);
      setEditGroupId(null);
      setTurnMenuOpen(false);
      setSearchQuery("");
      setOnlyChangedRepos(false);
      setActiveCommitView({ ...payload, baseOid });
      const target = {
        repoRelPath: payload.repo.relPath,
        filePath: payload.filePath,
        staged: false,
      };
      if (reviewViewMode === "files") {
        setSelected(null);
        setFlatReveal({
          key: `${payload.repo.relPath}::${payload.filePath}`,
          seq: Date.now(),
        });
      } else {
        suppressAutoPromoteRef.current = false;
        setSelected(target);
        setFocused(target);
        setInlineExpandedOrder([reviewFileKey(payload.repo.relPath, payload.filePath)]);
      }
    },
    [reviewViewMode],
  );

  // Put the caret at the end of a commit message once it arrives. Only a generation that finishes
  // while this pane is mounted does so: reopening the pane must never pull focus from the chat.
  const seenFocusSeqRef = useRef(focusRequest?.seq ?? -1);
  useEffect(() => {
    if (!focusRequest || seenFocusSeqRef.current === focusRequest.seq) return;
    seenFocusSeqRef.current = focusRequest.seq;
    const textarea = commitTextareaRefs.current[focusRequest.repoRelPath];
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, [focusRequest]);

  const sessionFiles = useMemo(
    () => extractChangedFiles(tab.chat.items, tab.cwd),
    [tab.chat.items, tab.cwd],
  );

  const editGroupFiles = useMemo(() => {
    if (!editGroupId) return null;
    const group = groupChatItems(tab.chat.items, false).find((entry) =>
      entry.kind === "assistant_turn" && entry.id === editGroupId,
    );
    return group?.kind === "assistant_turn" ? extractChangedFiles(group.assistants, tab.cwd) : [];
  }, [editGroupId, tab.chat.items, tab.cwd]);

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
        setCommitSelection((prev) => retainCommitFiles(prev, data.repos));
        setSnapshotError(null);
        publishGitChangedCount(targetCwd, data);
        publishGitFileStatusesFromSnapshot(targetCwd, data);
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

  // Probe .git metadata plus a bounded worktree status/stat stamp while this view is visible.
  // External git add/commit/abort and plain worktree file edits all invalidate the snapshot.
  useEffect(() => {
    const repos = snapshot?.repos.filter(repo => repo.indexStamp !== undefined);
    if (!repos?.length || !tab.cwd) return;
    let stopped = false;
    let checking = false;
    const check = async () => {
      if (document.hidden || checking || inFlightRef.current) return;
      checking = true;
      try {
        const stamps = await bridge.gitIndexStamps(tab.cwd, repos.map(repo => repo.relPath));
        if (!stopped && repos.some((repo,i) => stamps[i] !== repo.indexStamp)) void refreshGit();
      } catch {
        if (!stopped) void refreshGit();
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(check, repos.some(merging) ? 1200 : 4000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [tab.cwd, snapshot, refreshGit]);

  // Refresh on mount / tab.cwd change.
  // Only reset selection / historical turn state when switching tabs or cwds (not on initial mount,
  // so an incoming `reviewRevealRequest` with `turnKey` / `filePath` is preserved).
  const prevTabIdRef = useRef(tab.id);
  const prevCwdRef = useRef(tab.cwd);
  useEffect(() => {
    const previousTabId = prevTabIdRef.current;
    const previousCwd = prevCwdRef.current;
    prevTabIdRef.current = tab.id;
    prevCwdRef.current = tab.cwd;
    if (previousTabId !== tab.id || previousCwd !== tab.cwd) {
      // A generation belongs to the tab, not to this pane. It survives the pane moving to another
      // tab, and is cancelled only when the tab itself is pointed at another workspace.
      if (previousTabId === tab.id) cancelCommitGenerations(tab.id);
      if (previousCwd !== tab.cwd) {
        setSnapshot(null);
        setSnapshotError(null);
      }
      setCommitErrors({});
      setPullErrors({});
      setFocused(null);
      resetOpenDiffState();
      setActiveTurnKey(null);
      setActiveCommitView(null);
      setEditGroupId(null);
      setSessionReveal(null);
      setTurnMenuOpen(false);
      setCheckpointsOpen(false);
      setCommitSelection(new Set());
      setCollapsedUntrackedRepos({});
      setCommitTargetRepo(null);
      setGitDialog(null);
      setBranchMenu(null);
      setRowSelection(EMPTY_REVIEW_SELECTION);
      setContextMenu(null);
      setConfirmDialog(null);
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
  }, [tab.cwd, tab.id, refreshGit]);

  useEffect(() => {
    if (!reviewRevealRequest || reviewRevealRequest.seq <= lastHandledRevealSeqRef.current) return;

    if (reviewRevealRequest.editGroupId || reviewRevealRequest.scopeHint === "session") {
      lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
      userChoseScopeRef.current = true;
      setLiveScope("session");
      setActiveTurnKey(null);
      setActiveCommitView(null);
      setEditGroupId(reviewRevealRequest.editGroupId ?? null);
      setTurnMenuOpen(false);
      setSessionReveal(reviewRevealRequest.filePath
        ? { path: reviewRevealRequest.filePath, seq: reviewRevealRequest.seq }
        : null);
      return;
    }

    if (reviewRevealRequest.turnKey) {
      const turn = useReviewStore
        .getState()
        .getTurnByKey(sessionKey, reviewRevealRequest.turnKey);
      if (turn) {
        lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
        setActiveTurnKey(turn.key);
        setActiveCommitView(null);
        setEditGroupId(null);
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
              standalone: true,
            };
            suppressAutoPromoteRef.current = false;
            setFocused(target);
            setSelected(target);
          }
        } else {
          suppressAutoPromoteRef.current = false;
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
      setActiveCommitView(null);
      setEditGroupId(null);
      setTurnMenuOpen(false);
      if (reviewRevealRequest.source === "launcher" || reviewRevealRequest.scopeHint === "all") {
        userChoseScopeRef.current = true;
        setLiveScope("all");
        if (liveGitScope && (reviewRevealRequest.source === "header" || reviewRevealRequest.source === "launcher")) return;
        // Back from a historical/diff view: drop selection and filters so the
        // full repo list shows.
        suppressAutoPromoteRef.current = false;
        setSelected(null);
        setFocused(null);
        setSearchQuery("");
        setOnlyChangedRepos(false);
      } else if (reviewRevealRequest.source === "turn") {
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

    // Direct file reveal in the live workspace.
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
      setActiveCommitView(null);
      setEditGroupId(null);
      userChoseScopeRef.current = true;
      setLiveScope("all");
      if (entry) {
        if (reviewViewMode === "files") {
          setFlatReveal({ key: matchedKey, seq: reviewRevealRequest.seq });
        } else {
          setCollapsedRepos((prev) =>
            prev[entry.repo.relPath] ? { ...prev, [entry.repo.relPath]: false } : prev,
          );
          if (entry.file.status === "untracked") {
            setCollapsedUntrackedRepos((prev) =>
              prev[entry.repo.relPath] ? { ...prev, [entry.repo.relPath]: false } : prev,
            );
          }
          const target: SelectedTarget = {
            repoRelPath: entry.repo.relPath,
            filePath: entry.file.path,
            staged: entry.file.staged,
            standalone: true,
          };
          suppressAutoPromoteRef.current = false;
          setFocused(target);
          setSelected(target);
        }
      }
      return;
    }

    if (snapshot !== null && !refreshing) {
      lastHandledRevealSeqRef.current = reviewRevealRequest.seq;
    }
  }, [reviewRevealRequest, snapshot, refreshing, reviewViewMode, sessionKey, tab.id, liveGitScope]);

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

  // Share focus/visibility refresh with the header count; periodic status stays lightweight.
  useEffect(() => {
    if (!tab.cwd) return;
    return registerGitChangedCountRefresh(tab.cwd, refreshGit);
  }, [tab.cwd, refreshGit]);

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

  const allScopeCount = snapshot?.totalChangedFiles ?? 0;
  const sessionScopeCount =
    hasActiveSessionLedger ? sessionLedgerFiles.length : sessionFiles.length;

  useEffect(() => {
    if (userChoseScopeRef.current || activeTurnKey !== null || activeCommitView !== null) return;
    setLiveScope(sessionScopeCount > 0 ? "session" : "all");
  }, [sessionScopeCount, activeTurnKey, activeCommitView]);

  // Git views use either a historical workspace capture or the live workspace.
  const rawRepoGroups = useMemo<{ repo: RepoSummary; allFiles: UnifiedRepoFile[] }[]>(() => {
    const resolveRepo = (repoRelPath: string) =>
      snapshotRepoByRel.get(normalizeReviewPath(repoRelPath) || ".") ??
      makeFallbackRepo(tab.cwd, repoRelPath);

    if (activeCommitView) {
      const repo = resolveRepo(activeCommitView.repo.relPath);
      const { commit, detail, baseOid } = activeCommitView;
      const allFiles: UnifiedRepoFile[] = detail.files.map((stat) => {
        const wsRel =
          repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${stat.path}` : stat.path;
        const fileChange: RepoFileChange = {
          path: stat.path,
          oldPath: stat.oldPath,
          workspaceRelPath: wsRel,
          status: stat.status,
          staged: false,
          additions: stat.additions,
          deletions: stat.deletions,
          worktreeHash: null,
        };
        return {
          path: stat.path,
          file: fileChange,
          hasStaged: false,
          additions: stat.additions,
          deletions: stat.deletions,
          loadDiff: () =>
            bridge.reviewTreeFileDiff(
              tab.cwd,
              repo.relPath,
              baseOid,
              commit.hash,
              stat.path,
              stat.oldPath,
            ),
          loadDiffKey: `commit::${repo.relPath}::${commit.hash}::${stat.path}::${stat.oldPath ?? ""}`,
          fallbackContextSource:
            stat.status === "added"
              ? null
              : { kind: "tree", baseTree: baseOid, oldPath: stat.oldPath },
        };
      });
      return [{ repo, allFiles }];
    }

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
        const startRepoNorm = normalizeReviewPath(tf.repoRelPath) || ".";
        const startTree =
          activeTurn.start.find((r) => (normalizeReviewPath(r.relPath) || ".") === startRepoNorm)
            ?.tree ?? null;
        group.allFiles.push({
          path: tf.path,
          file: fileChange,
          hasStaged: false,
          additions: tf.additions,
          deletions: tf.deletions,
          loadDiff: () => useReviewStore.getState().loadTurnFileDiff(activeTurn, tf),
          loadDiffKey: `turn::${activeTurn.key}::${tf.repoRelPath}::${tf.path}`,
          fallbackContextSource: startTree
            ? { kind: "tree", baseTree: startTree, oldPath: tf.oldPath }
            : null,
        });
      }
      return [...byRepo.values()];
    }

    if (isSessionLedgerView) {
      const byRepo = new Map<string, { repo: RepoSummary; allFiles: UnifiedRepoFile[] }>();
      for (const entry of sessionLedgerFiles) {
        const key = normalizeReviewPath(entry.repoRelPath) || ".";
        let group = byRepo.get(key);
        if (!group) {
          group = { repo: resolveRepo(entry.repoRelPath), allFiles: [] };
          byRepo.set(key, group);
        }
        const fileChange: RepoFileChange = {
          path: entry.path,
          oldPath: entry.oldPath,
          workspaceRelPath: entry.workspaceRelPath,
          status: treeStatusToGitStatus(entry.status),
          staged: false,
          additions: entry.additions,
          deletions: entry.deletions,
          worktreeHash: liveHashByKey.get(`${entry.repoRelPath}::${entry.path}`) ?? null,
        };
        const startRepoNorm = normalizeReviewPath(entry.repoRelPath) || ".";
        const firstStartTree =
          entry.firstTurn.start.find(
            (r) => (normalizeReviewPath(r.relPath) || ".") === startRepoNorm,
          )?.tree ?? null;
        group.allFiles.push({
          path: entry.path,
          file: fileChange,
          hasStaged: false,
          additions: entry.additions,
          deletions: entry.deletions,
          loadDiff: () => loadAggregatedSessionFileDiff(entry),
          loadDiffKey: `session::${sessionKey}::${entry.firstTurn.key}..${entry.lastTurn.key}::${entry.key}`,
          fallbackContextSource: firstStartTree
            ? { kind: "tree", baseTree: firstStartTree, oldPath: entry.oldPath }
            : null,
        });
      }
      return [...byRepo.values()];
    }

    if (showSessionEdits) return [];

    const repos = snapshot?.repos ?? [];
    return repos
      .filter((repo) => (!onlyChangedRepos || merging(repo) || repo.totalChanged > 0))
      .map((repo) => ({ repo, allFiles: mergeRepoFiles(repo) }));
  }, [
    activeCommitView,
    activeTurn,
    isSessionLedgerView,
    sessionLedgerFiles,
    sessionKey,
    showSessionEdits,
    snapshot,
    onlyChangedRepos,
    snapshotRepoByRel,
    liveHashByKey,
    tab.cwd,
  ]);

  const filteredRepoEntries = useMemo(() => {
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
  const repoReorder = useRepoReorder(tab.cwd, snapshot?.repos, filteredRepoEntries, listScrollRef);
  const repoEntries = repoReorder.entries;

  const activeFlatEntries = useMemo<FlatReviewEntry[] | null>(() => {
    if (!isTreeDiffView) return null;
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
          fallbackContextSource: item.fallbackContextSource,
        });
      }
    }
    return out;
  }, [isTreeDiffView, rawRepoGroups]);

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
    if (isHistoricalTurn || isCommitDiffView || sessionTurns.length === 0) return map;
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
  }, [isHistoricalTurn, isCommitDiffView, sessionTurns, rawRepoGroups]);

  const filterEmptyMessage = activeCommitView
    ? msg("该提交没有文件改动")
    : activeTurn
      ? msg("第 {turn} 轮快照无文件改动", { turn: activeTurn.turnIndex + 1 })
      : isSessionLedgerView
        ? msg("本会话暂无匹配的文件改动")
        : undefined;

  const drafts = useDiffSources(tab.id, tab.cwd);
  const draftKeys = useMemo(() => new Set(drafts.map(({ repoRelPath, file }) =>
    reviewFileKey(repoRelPath, file.path))), [drafts]);
  // Staging or externally restoring a file may remove its last working-tree
  // change. Keep the editor reachable without adding a fake Git change.
  const detachedDrafts = useMemo(() => drafts.flatMap(({ repoRelPath, file }) => {
    const repo = snapshot?.repos.find((item) => item.relPath === repoRelPath);
    if (!repo || merging(repo) || repo.unstaged.some((item) => item.path === file.path)) return [];
    return [{ repo, file }];
  }), [drafts, snapshot]);

  const selectedTarget = useMemo<{
    draftOnly?: boolean;
    repo: RepoSummary;
    file: RepoFileChange;
    stagedFile?: RepoFileChange | null;
    unstagedFile?: RepoFileChange | null;
    loadDiff?: () => Promise<GitFileDiff | null>;
    loadDiffKey?: string;
    fallbackContextSource?: GitDiffContextSource | null;
  } | null>(() => {
    if (!selected) return null;

    if (isTreeDiffView) {
      for (const { repo, allFiles } of rawRepoGroups) {
        if (repo.relPath !== selected.repoRelPath) continue;
        const hit = allFiles.find((item) => item.path === selected.filePath);
        if (hit) {
          return {
            repo,
            file: hit.file,
            loadDiff: hit.loadDiff,
            loadDiffKey: hit.loadDiffKey,
            fallbackContextSource: hit.fallbackContextSource,
          };
        }
      }
      return null;
    }

    if (!snapshot) return null;
    const repo = snapshot.repos.find((r) => r.relPath === selected.repoRelPath);
    if (!repo) return null;
    const stagedMatch = repo.staged.find((f) => f.path === selected.filePath) ?? null;
    const unstagedMatch = repo.unstaged.find((f) => f.path === selected.filePath) ?? null;
    if (!unstagedMatch && !selected.staged) {
      const detached = detachedDrafts.find((item) =>
        item.repo === repo && item.file.path === selected.filePath);
      if (detached) return { ...detached, draftOnly: true };
    }
    const preferred = selected.staged
      ? (stagedMatch ?? unstagedMatch)
      : (unstagedMatch ?? stagedMatch);
    if (!preferred) return null;
    return {
      repo,
      file: preferred,
      stagedFile: stagedMatch,
      unstagedFile: unstagedMatch,
    };
  }, [isTreeDiffView, rawRepoGroups, snapshot, selected, detachedDrafts]);

  const handleCloseDiff = useCallback(() => {
    if (isWide) {
      if (selected) {
        const closedKey = reviewFileKey(selected.repoRelPath, selected.filePath);
        setInlineExpandedOrder((prev) => reorderInlineExpanded(prev, closedKey, false));
      }
      suppressAutoPromoteRef.current = true;
    }
    setSelected(null);
  }, [isWide, selected]);

  const visibleSelectableItems = useMemo(
    () =>
      collectVisibleSelectableItems(
        repoEntries,
        collapsedRepos,
        collapsedUntrackedRepos,
        isTreeDiffView,
      ),
    [repoEntries, collapsedRepos, collapsedUntrackedRepos, isTreeDiffView],
  );
  const visibleSelectableKeys = useMemo(
    () => visibleSelectableItems.map((item) => item.key),
    [visibleSelectableItems],
  );
  const visibleSelectableKeySet = useMemo(
    () => new Set(visibleSelectableKeys),
    [visibleSelectableKeys],
  );
  const visibleSelectableKeySetRef = useRef(visibleSelectableKeySet);
  visibleSelectableKeySetRef.current = visibleSelectableKeySet;

  useEffect(() => {
    setRowSelection((prev) => pruneRowSelection(prev, visibleSelectableKeySet));
  }, [visibleSelectableKeySet]);

  useEffect(() => {
    setRowSelection(EMPTY_REVIEW_SELECTION);
    setContextMenu(null);
  }, [liveScope, activeTurnKey, isTreeDiffView, reviewViewMode]);

  useEffect(() => {
    return () => {
      marqueeCleanupRef.current?.();
    };
  }, []);

  // Escape clears row multi-selection before closing an open diff viewer.
  useEffect(() => {
    if (repoReorder.draggingPath || rowSelection.selectedKeys.size === 0 || contextMenu || confirmDialog) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (turnMenuOpen || checkpointsOpen || branchMenu || gitDialog) return;
      if (
        !shouldConsumeReviewEscape(event, rootRef.current, {
          overlaySelector: REVIEW_ESCAPE_OVERLAY_SELECTOR,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setRowSelection(EMPTY_REVIEW_SELECTION);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    repoReorder.draggingPath,
    rowSelection.selectedKeys.size,
    contextMenu,
    confirmDialog,
    turnMenuOpen,
    checkpointsOpen,
    branchMenu,
    gitDialog,
  ]);

  // Allow Escape to close the diff viewer when focus is not inside a text input.
  useEffect(() => {
    if (!selectedTarget || repoReorder.draggingPath) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented || event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      if (
        rootRef.current?.closest("[inert]") ||
        turnMenuOpen ||
        checkpointsOpen ||
        branchMenu ||
        gitDialog ||
        contextMenu ||
        confirmDialog ||
        rowSelection.selectedKeys.size > 0
      ) {
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) {
        return;
      }
      event.preventDefault();
      handleCloseDiff();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    repoReorder.draggingPath,
    selectedTarget,
    handleCloseDiff,
    turnMenuOpen,
    checkpointsOpen,
    branchMenu,
    gitDialog,
    contextMenu,
    confirmDialog,
    rowSelection.selectedKeys.size,
  ]);

  const inGitTreeView = !showSessionEdits && reviewViewMode === "repo";
  useLayoutEffect(() => {
    if (!layout) return;
    const prevIsWide = prevIsWideRef.current;
    if (prevIsWide === null) {
      prevIsWideRef.current = isWide;
      return;
    }
    if (!inGitTreeView || prevIsWide === isWide) return;
    prevIsWideRef.current = isWide;

    const next = syncWidthChange({
      isWide,
      selected,
      selectedExists: selectedTarget !== null,
      inlineExpandedOrder,
      suppressAutoPromote: suppressAutoPromoteRef.current,
      repoEntries,
      collapsedRepos,
      collapsedUntrackedRepos,
    });
    if (!next) return;

    if (next.inlineExpandedOrder !== undefined) setInlineExpandedOrder(next.inlineExpandedOrder);
    if (next.selected !== undefined) setSelected(next.selected);
    if (next.focused !== undefined) setFocused(next.focused);
    if (next.revealKey) {
      suppressAutoPromoteRef.current = false;
      setWidthReveal((prev) => ({ key: next.revealKey!, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, [
    layout,
    isWide,
    inGitTreeView,
    repoEntries,
    collapsedRepos,
    collapsedUntrackedRepos,
    inlineExpandedOrder,
    selected,
    selectedTarget,
  ]);

  useLayoutEffect(() => {
    if (!widthReveal || !inGitTreeView) return;
    const listEl = listScrollRef.current;
    if (!listEl) return;

    const findItemEl = () =>
      Array.from(listEl.querySelectorAll<HTMLElement>("[data-review-item-key]")).find(
        (el) => el.dataset.reviewItemKey === widthReveal.key,
      ) ?? null;

    let active = true;
    const adjust = () => {
      if (!active) return;
      const itemEl = findItemEl();
      if (!itemEl) return;
      const rowEl = itemEl.querySelector<HTMLElement>("[data-review-row-container]") ?? itemEl;
      const containerRect = listEl.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      const itemRect = itemEl.getBoundingClientRect();
      const delta = computeMinimalRevealDelta({
        containerTop: containerRect.top,
        containerHeight: containerRect.height,
        rowTop: rowRect.top,
        itemBottom: itemRect.bottom,
      });
      if (Math.abs(delta) >= 1) {
        listEl.scrollTop += delta;
      }
    };

    adjust();

    // Keep tracking briefly while earlier or target inline previews grow after async diff load.
    let timer: number | null = null;
    const teardown = (clearReveal: boolean) => {
      active = false;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      observer?.disconnect();
      listEl.removeEventListener("wheel", onUserInteract);
      listEl.removeEventListener("pointerdown", onUserInteract);
      listEl.removeEventListener("touchstart", onUserInteract);
      listEl.removeEventListener("keydown", onUserInteract);
      if (clearReveal) setWidthReveal(null);
    };
    const onUserInteract = () => teardown(true);

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(adjust) : null;
    if (observer) {
      observer.observe(listEl);
      if (listContentRef.current) observer.observe(listContentRef.current);
      const itemEl = findItemEl();
      if (itemEl) observer.observe(itemEl);
    }

    listEl.addEventListener("wheel", onUserInteract, { passive: true });
    listEl.addEventListener("pointerdown", onUserInteract, { passive: true });
    listEl.addEventListener("touchstart", onUserInteract, { passive: true });
    listEl.addEventListener("keydown", onUserInteract);
    timer = window.setTimeout(() => teardown(true), 1200);

    return () => teardown(false);
  }, [widthReveal, inGitTreeView]);

  const isFileChecked = (repo: RepoSummary, path: string) =>
    commitSelection.has(commitFileKey(repo, path));

  const toggleChecked = (repo: RepoSummary, files: UnifiedRepoFile[]) => {
    setCommitTargetRepo(repo.relPath);
    setCommitSelection((prev) => toggleCommitFiles(prev, repo, files));
    setCommitErrors((prev) => {
      if (!prev[repo.relPath]) return prev;
      const next = { ...prev };
      delete next[repo.relPath];
      return next;
    });
  };

  const toggleRepoCollapse = (repoRelPath: string) => {
    setCollapsedRepos((prev) => ({ ...prev, [repoRelPath]: !prev[repoRelPath] }));
  };

  const toggleUntrackedCollapse = (repoRelPath: string) => {
    setCollapsedUntrackedRepos((prev) => ({ ...prev, [repoRelPath]: !prev[repoRelPath] }));
  };

  const handleOpenDiff = (repo: RepoSummary, file: RepoFileChange) => {
    const standalone = !isWide || selected?.standalone === true;
    const next: SelectedTarget = {
      repoRelPath: repo.relPath,
      filePath: file.path,
      staged: file.staged,
      ...(standalone ? { standalone: true } : {}),
    };
    suppressAutoPromoteRef.current = false;
    setFocused(next);
    setSelected(next);
    markFileReadIfNeeded(file);
  };

  const markFileReadIfNeeded = (file: RepoFileChange) => {
    if (isHistoricalTurn || isCommitDiffView) return;
    const wsPath = file.workspaceRelPath || file.path;
    const normPath = normalizeReviewPath(wsPath);
    const store = useReviewStore.getState();
    const readEntry = store.readProgressBySession[sessionKey]?.[normPath];
    if (getFileReadStatus(readEntry, { worktreeHash: file.worktreeHash }) !== "read") {
      store.markFileRead({
        sessionKey,
        workspaceRelPath: wsPath,
        worktreeHash: file.worktreeHash,
        read: true,
      });
    }
  };

  const handleJumpToWorkspaceFile = (
    workspaceRelPath: string,
    line?: number,
    knownRelative = true,
    newTab = false,
  ) => {
    void openFileInWorkbench(workspaceRelPath, {
      tabId: tab.id,
      cwd: tab.cwd,
      sessionId: tab.chat.sessionId,
      line,
      knownRelative,
      newTab,
    });
  };

  // Starts the generation and returns at once; `src/git/commit-gen.ts` owns the task from here.
  const handleGenerateCommitMessage = (
    repo: RepoSummary,
    checkedFiles: UnifiedRepoFile[],
  ) => {
    const requestCwd = tab.cwd;
    if (!requestCwd || checkedFiles.length === 0 || busyRepo === repo.relPath) {
      return;
    }

    const latest = useApp.getState();
    const reason = commitUnavailableReason(latest, commitRuntime(latest.settings.commitHarness, tab.harness));
    if (reason) {
      showToast(reason, "warn");
      return;
    }

    const stagedByPath = new Map(repo.staged.map((f) => [f.path, f]));
    const unstagedByPath = new Map(repo.unstaged.map((f) => [f.path, f]));

    startCommitGeneration(
      {
        tabId: tab.id,
        cwd: requestCwd,
        repo: {
          relPath: repo.relPath,
          name: repo.name,
          absPath: repo.absPath,
          branch: repo.branch,
          detached: repo.detached,
        },
        settings: useApp.getState().settings,
        uiLanguage: document.documentElement.lang,
        files: checkedFiles.map((item) => {
          const stagedChange = stagedByPath.get(item.path);
          const unstagedChange = unstagedByPath.get(item.path);
          return {
            path: item.path,
            oldPath: stagedChange?.oldPath ?? unstagedChange?.oldPath ?? item.file.oldPath ?? null,
            status: item.file.status,
            hasStaged: Boolean(stagedChange),
            hasUnstaged: Boolean(unstagedChange),
            worktreeHash:
              unstagedChange?.worktreeHash ??
              stagedChange?.worktreeHash ??
              item.file.worktreeHash ??
              null,
            additions: item.additions,
            deletions: item.deletions,
          };
        }),
      },
      {
        fetchContext: (cwd, repo) => bridge.gitCommitContext(cwd, repo),
        fetchFileDiff: (cwd, repoRelPath, filePath, staged, untracked) =>
          bridge.gitFileDiff(cwd, repoRelPath, filePath, staged, untracked, true),
        generate: (params) => useApp.getState().generateCommitMessage(params),
        tabCwd: (tabId) => useApp.getState().tabs[tabId]?.cwd ?? null,
        notify: (text, level) => useApp.getState().showToast(text, level),
      },
    );
  };

  const executeCommit = async (
    repo: RepoSummary,
    paths: string[],
    message: string,
  ) => {
    if (!tab.cwd || !message || paths.length === 0) return;
    cancelCommitGeneration(tab.id, repo.relPath);
    setCommitErrors((prev) => {
      if (!prev[repo.relPath]) return prev;
      const next = { ...prev };
      delete next[repo.relPath];
      return next;
    });
    setBusyAction({ repo: repo.relPath, kind: "commit" });
    try {
      const res = await bridge.gitCommit(
        tab.cwd,
        repo.relPath,
        message,
        false,
        paths,
        repo.detached ? undefined : repo.branch,
      );
      if (!res.ok) {
        setCommitErrors((prev) => ({ ...prev, [repo.relPath]: res.message }));
        showToast(res.message, "error");
        return;
      }

      showToast(res.message, "info");
      setCommitDraft(tab.id, repo.relPath, "");
      clearCheckedPaths(repo, paths);

      await refreshGit();
    } catch (err) {
      const text = formatError(err);
      setCommitErrors((prev) => ({ ...prev, [repo.relPath]: text }));
      showToast(text, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const runCommit = async (
    repo: RepoSummary,
    checkedFiles: UnifiedRepoFile[],
  ) => {
    const message = (commitDrafts[repo.relPath] ?? "").trim();
    const checkedPaths = checkedFiles.map((item) => item.path);
    if (!tab.cwd || !message || checkedPaths.length === 0 || busyRepo) return;

    const targetCwd = tab.cwd;
    const reviewedSnapshot = buildPreCommitReviewedSnapshot(targetCwd, repo, checkedFiles);
    setCommitErrors((prev) => {
      if (!prev[repo.relPath]) return prev;
      const next = { ...prev };
      delete next[repo.relPath];
      return next;
    });
    setBusyAction({ repo: repo.relPath, kind: "commit" });
    let freshSnapshot: WorkspaceGitSnapshot;
    try {
      freshSnapshot = await bridge.gitWorkspaceSnapshot(targetCwd);
    } catch (err) {
      const text = formatError(err);
      setCommitErrors((prev) => ({ ...prev, [repo.relPath]: text }));
      showToast(text, "error");
      setBusyAction(null);
      return;
    }
    if (activeCwdRef.current !== targetCwd) {
      setBusyAction(null);
      return;
    }

    const freshRepo = freshSnapshot.repos.find((item) => item.relPath === repo.relPath) ?? null;
    const drift = diffPreCommitSnapshot(reviewedSnapshot, freshRepo);
    if (drift.hasDrift) {
      setSnapshot(freshSnapshot);
      setCommitSelection((prev) => retainCommitFiles(prev, freshSnapshot.repos));
      setSnapshotError(null);
      publishGitChangedCount(targetCwd, freshSnapshot);
      publishGitFileStatusesFromSnapshot(targetCwd, freshSnapshot);
      const overridePaths = filterFreshCommitPaths(checkedPaths, freshRepo);
      const overrideSet = new Set(overridePaths);
      const mixedCount = freshRepo
        ? findMixedStagedFiles(
            [...buildRepoFileMap(freshRepo).values()].filter((file) => overrideSet.has(file.path)),
          ).length
        : 0;
      setCommitDriftDialog({
        repo,
        message,
        freshRepo,
        drift,
        mixedCount,
        overridePaths,
      });
      setBusyAction(null);
      return;
    }

    await executeCommit(repo, checkedPaths, message);
  };

  const clearCheckedPaths = (repo: RepoSummary, paths: string[]) => {
    setCommitSelection((prev) => {
      const next = new Set(prev);
      for (const path of paths) next.delete(commitFileKey(repo, path));
      return next;
    });
  };

  const runSync = async (repo: RepoSummary) => {
    if (!tab.cwd || busyRepo) return;
    setPullErrors((prev) => {
      if (!prev[repo.relPath]) return prev;
      const next = { ...prev };
      delete next[repo.relPath];
      return next;
    });
    setBusyAction({ repo: repo.relPath, kind: "pull" });
    try {
      const res = await bridge.gitSync(tab.cwd, repo.relPath, "pull");
      if (res.ok) {
        showToast(res.output || msg("拉取成功"), "info");
      } else {
        const text = res.output || msg("拉取失败");
        setPullErrors((prev) => ({ ...prev, [repo.relPath]: text }));
        showToast(text, "error");
      }
    } catch (err) {
      const text = formatError(err);
      setPullErrors((prev) => ({ ...prev, [repo.relPath]: text }));
      showToast(text, "error");
    } finally {
      setBusyAction(null);
      await refreshGit();
    }
  };

  // A branch switch/create mutates refs the list displays; drop stale selection.
  const afterBranchChanged = useCallback(() => {
    resetOpenDiffState();
    setFocused(null);
    void refreshGit();
  }, [refreshGit, resetOpenDiffState]);

  const showSplitDiff = isWide && selectedTarget !== null;
  const isMultiRepo = repoEntries.length > 1;

  // Repos that can be committed from the docked CommitBox (live working-tree view only).
  const dirtyRepoGroups = useMemo(
    () => (isTreeDiffView ? [] : rawRepoGroups.filter((group) => !merging(group.repo) && group.allFiles.length > 0)),
    [isTreeDiffView, rawRepoGroups],
  );
  const commitGroup =
    dirtyRepoGroups.find((group) => group.repo.relPath === commitTargetRepo) ??
    dirtyRepoGroups[0] ??
    null;

  const handleActivateFile = (repo: RepoSummary, item: UnifiedRepoFile) => {
    setCommitTargetRepo(repo.relPath);
    if (isWide) {
      handleOpenDiff(repo, item.file);
      return;
    }
    const key = reviewFileKey(repo.relPath, item.path);
    setFocused({ repoRelPath: repo.relPath, filePath: item.path, staged: item.file.staged });
    const opening = !inlineExpandedSet.has(key);
    if (opening) suppressAutoPromoteRef.current = false;
    setInlineExpandedOrder((prev) => reorderInlineExpanded(prev, key, opening));
    if (opening) markFileReadIfNeeded(item.file);
  };

  const handleRowClick = (repo: RepoSummary, item: UnifiedRepoFile, event: ReactMouseEvent) => {
    if (suppressClickAfterMarqueeRef.current) {
      suppressClickAfterMarqueeRef.current = false;
      event.preventDefault();
      return;
    }
    const key = reviewFileKey(repo.relPath, item.path);
    if (event.shiftKey) {
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      const fallbackAnchor = focused
        ? reviewFileKey(focused.repoRelPath, focused.filePath)
        : selected
          ? reviewFileKey(selected.repoRelPath, selected.filePath)
          : null;
      setRowSelection((prev) =>
        selectRangeSelection(
          prev,
          visibleSelectableKeys,
          key,
          fallbackAnchor,
          isMultiSelectModifier(event, IS_MAC),
        ),
      );
      return;
    }
    if (isMultiSelectModifier(event, IS_MAC)) {
      event.preventDefault();
      setRowSelection((prev) => toggleRowSelection(prev, key));
      return;
    }
    if (rowSelectionRef.current.selectedKeys.size > 0) {
      setRowSelection(EMPTY_REVIEW_SELECTION);
    }
    handleActivateFile(repo, item);
  };

  const handleRowContextMenu = (repo: RepoSummary, item: UnifiedRepoFile, event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const key = reviewFileKey(repo.relPath, item.path);
    const { targets, nextSelection } = resolveContextMenuTargets(
      rowSelectionRef.current,
      visibleSelectableItems,
      key,
    );
    if (targets.length === 0) return;
    if (nextSelection !== rowSelectionRef.current) {
      setRowSelection(nextSelection);
    }
    const triggerEl =
      (event.currentTarget as HTMLElement).querySelector<HTMLElement>("[data-review-row]") ??
      (event.currentTarget as HTMLElement);
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      targets,
      triggerEl,
    });
  };

  const handleListBlankClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressClickAfterMarqueeRef.current) {
      suppressClickAfterMarqueeRef.current = false;
      return;
    }
    if (rowSelectionRef.current.selectedKeys.size === 0) return;
    if (isMultiSelectModifier(event, IS_MAC) || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-review-row-container], button, input, textarea, a")) return;
    setRowSelection(EMPTY_REVIEW_SELECTION);
  };

  const handleListMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !isMultiSelectModifier(event, IS_MAC)) return;
    if (isTreeDiffView || !visibleSelectableItems.some((item) => !item.readOnly)) return;
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.closest("button:not([data-review-row]), input, textarea, select, [data-review-action]")) {
      return;
    }
    const scrollEl = listScrollRef.current;
    if (!scrollEl) return;

    event.preventDefault();
    marqueeCleanupRef.current?.();

    const initialRect = scrollEl.getBoundingClientRect();
    const startClient = { x: event.clientX, y: event.clientY };
    const startContent = {
      x: event.clientX - initialRect.left - scrollEl.clientLeft + scrollEl.scrollLeft,
      y: event.clientY - initialRect.top - scrollEl.clientTop + scrollEl.scrollTop,
    };
    const baselineKeys = new Set(rowSelectionRef.current.selectedKeys);

    let active = false;
    let lastClient = { ...startClient };
    let rafId: number | null = null;

    const updateMarquee = () => {
      const rect = scrollEl.getBoundingClientRect();
      const maxW = Math.max(0, scrollEl.clientWidth - 1);
      const maxH = Math.max(0, scrollEl.scrollHeight - 1);
      const currentContent = {
        x: lastClient.x - rect.left - scrollEl.clientLeft + scrollEl.scrollLeft,
        y: lastClient.y - rect.top - scrollEl.clientTop + scrollEl.scrollTop,
      };
      const normalized = normalizeMarqueeRect(startContent, currentContent, {
        width: maxW,
        height: maxH,
      });

      const validKeys = visibleSelectableKeySetRef.current;
      const rowBoxes: { key: string; rect: { left: number; top: number; right: number; bottom: number } }[] = [];
      for (const itemEl of scrollEl.querySelectorAll<HTMLElement>("[data-review-item-key]")) {
        const key = itemEl.dataset.reviewItemKey;
        if (!key || !validKeys.has(key)) continue;
        const rowEl = itemEl.querySelector<HTMLElement>("[data-review-row-container]") ?? itemEl;
        const r = rowEl.getBoundingClientRect();
        rowBoxes.push({
          key,
          rect: {
            left: r.left - rect.left - scrollEl.clientLeft + scrollEl.scrollLeft,
            right: r.right - rect.left - scrollEl.clientLeft + scrollEl.scrollLeft,
            top: r.top - rect.top - scrollEl.clientTop + scrollEl.scrollTop,
            bottom: r.bottom - rect.top - scrollEl.clientTop + scrollEl.scrollTop,
          },
        });
      }

      const hits = collectMarqueeHitKeys(normalized, rowBoxes);
      setMarqueeRect(normalized);
      setRowSelection((prev) => ({
        selectedKeys: computeMarqueeSelection(baselineKeys, hits),
        anchorKey: hits.length > 0 ? hits[hits.length - 1] : prev.anchorKey,
      }));
    };

    const tickAutoScroll = () => {
      if (!active) return;
      const rect = scrollEl.getBoundingClientRect();
      const step = computeAutoScrollStep(lastClient.y, rect.top, rect.bottom);
      if (step !== 0) {
        const prevTop = scrollEl.scrollTop;
        scrollEl.scrollTop += step;
        if (scrollEl.scrollTop !== prevTop) {
          updateMarquee();
        }
      }
      rafId = window.requestAnimationFrame(tickAutoScroll);
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      lastClient = { x: moveEvent.clientX, y: moveEvent.clientY };
      if (!active) {
        if (!hasExceededDragThreshold(startClient, lastClient)) return;
        active = true;
        setIsMarqueeDragging(true);
        setContextMenu(null);
        window.getSelection()?.removeAllRanges();
        rafId = window.requestAnimationFrame(tickAutoScroll);
      }
      updateMarquee();
    };

    const cleanup = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onEnd);
      window.removeEventListener("blur", onEnd);
      marqueeCleanupRef.current = null;
    };

    const onEnd = () => {
      cleanup();
      if (!active) return;
      suppressClickAfterMarqueeRef.current = true;
      const swallowClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        suppressClickAfterMarqueeRef.current = false;
        window.removeEventListener("click", swallowClick, true);
      };
      window.addEventListener("click", swallowClick, true);
      window.setTimeout(() => {
        suppressClickAfterMarqueeRef.current = false;
        window.removeEventListener("click", swallowClick, true);
      }, 0);
      setMarqueeRect(null);
      setIsMarqueeDragging(false);
    };

    marqueeCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onEnd);
    window.addEventListener("blur", onEnd);
  };

  const handleCopyItemPaths = useCallback(
    async (items: ReviewSelectableItem[]) => {
      if (items.length === 0) return;
      const paths = items.map((item) => item.workspaceRelPath || item.path);
      const copied = await writeClipboardText(paths.join("\n"));
      if (copied) {
        showToast(
          paths.length === 1
            ? msg("已复制 {path}", { path: paths[0] })
            : msg("已复制 {count} 条路径", { count: paths.length }),
          "info",
        );
      } else {
        showToast(msg("复制路径失败"), "error");
      }
    },
    [showToast],
  );

  const handleBulkToggleCommit = useCallback(
    (items: ReviewSelectableItem[], check: boolean) => {
      if (items.length === 0) return;
      setCommitTargetRepo(items[0].repoRelPath);
      setCommitSelection((prev) => {
        const next = new Set(prev);
        for (const item of items) {
          const key = commitFileKey(item.repo, item.path);
          if (check) next.add(key);
          else next.delete(key);
        }
        return next;
      });
      setCommitErrors((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const item of items) {
          if (next[item.repoRelPath]) {
            delete next[item.repoRelPath];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [],
  );

  const handleConfirmFileAction = useCallback(async () => {
    if (!confirmDialog || confirmBusy || !tab.cwd) return;
    const { kind, items } = confirmDialog;
    if (items.length === 0) {
      setConfirmDialog(null);
      return;
    }

    setConfirmBusy(true);
    const succeeded: ReviewSelectableItem[] = [];
    const failed: { item: ReviewSelectableItem; reason: string }[] = [];

    try {
      for (const item of items) {
        try {
          const res = await bridge.gitFileAction(
            tab.cwd,
            item.repoRelPath,
            kind,
            item.path,
            kind === "delete" ? item.status === "untracked" : false,
            kind === "discard" || kind === "delete" ? (item.file.worktreeHash ?? null) : null,
          );
          if (res.ok) {
            succeeded.push(item);
          } else {
            failed.push({ item, reason: res.message || item.path });
          }
        } catch (err) {
          failed.push({ item, reason: formatError(err) });
        }
      }

      if (succeeded.length > 0) {
        const succeededKeys = new Set(succeeded.map((item) => item.key));
        setRowSelection((prev) => removeRowSelectionKeys(prev, succeededKeys));

        if (kind === "delete") {
          setCommitSelection((prev) => {
            const next = new Set(prev);
            for (const item of succeeded) {
              next.delete(commitFileKey(item.repo, item.path));
            }
            return next;
          });
          const vanishedUntrackedKeys = new Set(
            succeeded.filter((item) => item.status === "untracked").map((item) => item.key),
          );
          if (vanishedUntrackedKeys.size > 0) {
            setInlineExpandedOrder((prev) =>
              prev.filter((key) => !vanishedUntrackedKeys.has(key)),
            );
            setSelected((prev) =>
              prev && vanishedUntrackedKeys.has(reviewFileKey(prev.repoRelPath, prev.filePath))
                ? null
                : prev,
            );
            setFocused((prev) =>
              prev && vanishedUntrackedKeys.has(reviewFileKey(prev.repoRelPath, prev.filePath))
                ? null
                : prev,
            );
          }
        }
      }

      await refreshGit();
      setConfirmDialog(null);

      if (failed.length === 0) {
        if (succeeded.length === 1) {
          const name = formatDisplayPath(succeeded[0].path).fileName;
          showToast(
            kind === "delete"
              ? msg("已删除 {name}", { name })
              : msg("已还原 {name}", { name }),
            "info",
          );
        } else {
          showToast(
            kind === "delete"
              ? msg("已删除 {count} 个文件", { count: succeeded.length })
              : msg("已还原 {count} 个文件", { count: succeeded.length }),
            "info",
          );
        }
      } else if (succeeded.length > 0) {
        showToast(
          kind === "delete"
            ? msg("已删除 {ok} 个文件，{fail} 个失败：{reason}", {
                ok: succeeded.length,
                fail: failed.length,
                reason: failed[0].reason,
              })
            : msg("已还原 {ok} 个文件，{fail} 个失败：{reason}", {
                ok: succeeded.length,
                fail: failed.length,
                reason: failed[0].reason,
              }),
          "warn",
        );
      } else {
        showToast(
          kind === "delete"
            ? msg("删除失败：{reason}", { reason: failed[0].reason })
            : msg("还原失败：{reason}", { reason: failed[0].reason }),
          "error",
        );
      }
    } finally {
      setConfirmBusy(false);
    }
  }, [confirmDialog, confirmBusy, tab.cwd, refreshGit, showToast]);

  const contextMenuModel = useMemo(
    () =>
      contextMenu
        ? buildContextMenuModel(contextMenu.targets, (item) =>
            isFileChecked(item.repo, item.path),
          )
        : null,
    [contextMenu, commitSelection],
  );

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    setOnlyChangedRepos(false);
  };

  // ↑/↓ move between file rows; in wide mode with a diff open the diff follows the focus.
  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const origin = event.target as HTMLElement;
    const container = origin.closest<HTMLElement>("[data-review-row-container]");
    if (!container) return;
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-review-row]"),
    );
    const current = container.querySelector<HTMLButtonElement>("[data-review-row]");
    const index = current ? rows.indexOf(current) : -1;
    const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.scrollIntoView({ block: "nearest" });
    if (isWide && selectedTarget) next.click();
  };

  const syncButtonClass =
    "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50";

  const renderRepoHeader = (
    repo: RepoSummary,
    allFiles: UnifiedRepoFile[],
    index: number,
    isCollapsed: boolean,
  ) => {
    const collapsible = isMultiRepo;
    const isRepoBusy = busyRepo === repo.relPath;
    const isPullingRepo = busyAction?.repo === repo.relPath && busyAction.kind === "pull";
    const branchLabel = repo.detached
      ? repo.branch.includes("detached")
        ? repo.branch
        : `detached@${repo.branch}`
      : repo.branch;

    const upstreamBranch = repo.upstream?.includes("/")
      ? repo.upstream.slice(repo.upstream.indexOf("/") + 1)
      : repo.upstream;
    const showUpstreamAlias = Boolean(
      repo.upstream && upstreamBranch && upstreamBranch !== repo.branch,
    );
    const branchTitleParts = [msg("分支 {branch}", { branch: branchLabel })];
    if (repo.upstream) branchTitleParts.push(msg("上游 {upstream}", { upstream: repo.upstream }));
    if (repo.unpushedCommits > 0) {
      branchTitleParts.push(msg("{count} 个未推送提交", { count: repo.unpushedCommits }));
    }
    if (repo.behind > 0) branchTitleParts.push(`↓${repo.behind}`);
    const branchTitle = branchTitleParts.join(" · ");

    const chips = !isTreeDiffView && merging(repo) ? (
      <span
        className={`shrink-0 rounded-full px-1.5 py-px text-ui-xs font-medium leading-[1.3] ${
          conflicts(repo).length > 0 ? "bg-warn-soft text-warn" : "bg-ok-soft text-ok"
        }`}
      >
        {conflicts(repo).length > 0 ? msg("合并中") : msg("待提交")}
      </span>
    ) : allFiles.length > 0 ? (
      <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px font-mono text-ui-xs font-medium leading-[1.3] tabular-nums text-blue">
        {allFiles.length}
      </span>
    ) : (
      <span className="shrink-0 font-mono text-ui-xs text-subtle">{msg("干净")}</span>
    );

    const branchDisabled = merging(repo) || isRepoBusy;

    return (
      <div
        data-repo-header={repo.relPath}
        onMouseDown={collapsible ? (event) => repoReorder.onMouseDown(event, index) : undefined}
        className={`flex items-start justify-between gap-1.5 px-2.5 py-2${
          collapsible ? " cursor-default select-none" : ""
        }`}
      >
        <div className="min-w-0 flex-1">
          {collapsible ? (
            <button
              type="button"
              data-repo-title={repo.relPath}
              onKeyDown={(event) => repoReorder.onKeyDown(event, index)}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              onClick={(event) => {
                if (repoReorder.suppressClick(event)) return;
                if (isCollapsed && allFiles.length > 0) setCommitTargetRepo(repo.relPath);
                toggleRepoCollapse(repo.relPath);
              }}
              aria-expanded={!isCollapsed}
              aria-label={isCollapsed ? msg("展开 {name}", { name: repo.name }) : msg("折叠 {name}", { name: repo.name })}
              title={msg("{name} · 拖动或按 ⌥↑ / ⌥↓ 调整仓库顺序", { name: repo.name })}
              className="-mx-1 flex w-[calc(100%+8px)] cursor-default select-none items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-hover"
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted">
                <IconChevronRight
                  size={13}
                  className={`transition-transform duration-150 ${isCollapsed ? "" : "rotate-90"}`}
                />
              </span>
              <span className="truncate text-ui font-semibold text-ink-strong">{repo.name}</span>
              {chips}
            </button>
          ) : (
            <div className="flex items-center gap-1.5 px-1 py-0.5">
              <span className="truncate text-ui font-semibold text-ink-strong">{repo.name}</span>
              {chips}
            </div>
          )}
          {liveGitScope ? (
            <button
              type="button"
              disabled={branchDisabled}
              onClick={(event) =>
                setBranchMenu(branchMenu?.anchor === event.currentTarget ? null : { repo, anchor: event.currentTarget })
              }
              title={
                merging(repo)
                  ? msg("{branchTitle} · 合并进行中，暂不能切换分支", { branchTitle })
                  : branchTitle
              }
              aria-label={msg("{name} 分支 {branch}，点击管理分支", {
                name: repo.name,
                branch: branchLabel,
              })}
              className={`mt-0.5 flex max-w-full items-center gap-1 rounded-md px-1 py-0.5 text-left font-mono text-ui-xs text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-ink disabled:opacity-50 ${
                collapsible ? "ml-[22px]" : ""
              }`}
            >
              <IconGitBranch size={10} className="shrink-0 text-subtle" />
              <span className="truncate">{branchLabel}</span>
              <IconChevronDown size={10} className="shrink-0 text-subtle" />
              {showUpstreamAlias && (
                <span className="max-w-[45%] truncate text-subtle">→ {repo.upstream}</span>
              )}
            </button>
          ) : (
            <div
              title={branchTitle}
              className={`mt-0.5 flex items-center gap-1 px-1 font-mono text-ui-xs text-muted ${
                collapsible ? "ml-[22px]" : ""
              }`}
            >
              <IconGitBranch size={10} className="shrink-0 text-subtle" />
              <span className="truncate">{branchLabel}</span>
              {showUpstreamAlias && (
                <span className="max-w-[45%] truncate text-subtle">→ {repo.upstream}</span>
              )}
            </div>
          )}
        </div>

        {liveGitScope && !merging(repo) && (
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={isRepoBusy || !repo.hasHead}
              onClick={() => setGitDialog({ kind: "history", repo })}
              title={
                !repo.hasHead
                  ? msg("当前分支尚未产生提交")
                  : repo.unpushedCommits > 0
                    ? msg("本地有 {count} 次未推送提交（不限目标远端）· 点击查看历史与回退", {
                        count: repo.unpushedCommits,
                      })
                    : msg("查看提交历史与回退")
              }
              aria-label={msg("{name} 提交历史与回退", { name: repo.name })}
              className={syncButtonClass}
            >
              <IconGitCommit
                size={13}
                className={repo.unpushedCommits > 0 ? "text-ok" : undefined}
              />
              <span className="@max-[380px]:hidden">
                {repo.unpushedCommits > 0 ? msg("已提交") : msg("历史")}
              </span>
              {repo.unpushedCommits > 0 && (
                <span className="rounded-full bg-ok-soft px-1.5 py-px font-mono text-[10.5px] font-medium leading-[1.3] tabular-nums text-ok">
                  {repo.unpushedCommits}
                </span>
              )}
            </button>
            {!repo.detached && (
              <button
                type="button"
                disabled={isRepoBusy}
                aria-busy={isPullingRepo}
                onClick={() => repo.upstream ? void runSync(repo) : setGitDialog({ kind: "pull", repo })}
                title={repo.upstream
                  ? msg("拉取 {upstream}（优先快进，分叉时合并并自动暂存本地修改）", {
                      upstream: repo.upstream,
                    })
                  : msg("选择远程分支拉取到当前分支，不设置上游")}
                aria-label={msg("拉取 {name}", { name: repo.name })}
                className={syncButtonClass}
              >
                {isPullingRepo ? (
                  <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
                ) : (
                  <IconCloudDownload size={12.5} />
                )}
                <span className="@max-[340px]:hidden">{msg("拉取")}</span>
                {repo.behind > 0 && (
                  <span className="font-mono text-ui-xs tabular-nums text-warn">↓{repo.behind}</span>
                )}
              </button>
            )}
            <button
              type="button"
              disabled={isRepoBusy || repo.detached}
              onClick={() => setGitDialog({ kind: "push", repo })}
              title={repo.detached ? msg("HEAD 处于分离状态，无法推送") : msg("推送到远程分支")}
              aria-label={repo.upstream ? msg("推送 {name}", { name: repo.name }) : msg("发布 {name}", { name: repo.name })}
              className={syncButtonClass}
            >
              <IconCloudUpload size={12.5} />
              <span className="@max-[340px]:hidden">{repo.upstream ? msg("推送") : msg("发布")}</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderRepoFilesBody = (
    repo: RepoSummary,
    allFiles: UnifiedRepoFile[],
    visibleFiles: UnifiedRepoFile[],
  ) => {
    const readOnly = isTreeDiffView || merging(repo);
    const trackedVisible = visibleFiles.filter((item) => item.file.status !== "untracked");
    const untrackedVisible = visibleFiles.filter((item) => item.file.status === "untracked");
    const trackedAll = allFiles.filter((item) => item.file.status !== "untracked");

    const checkedTrackedCount = trackedAll.filter((item) =>
      isFileChecked(repo, item.path),
    ).length;
    const allTrackedChecked =
      trackedVisible.length > 0 &&
      trackedVisible.every((item) => isFileChecked(repo, item.path));
    const someTrackedChecked = trackedVisible.some((item) =>
      isFileChecked(repo, item.path),
    );

    const isUntrackedCollapsed = collapsedUntrackedRepos[repo.relPath] === true;
    const allUntrackedChecked =
      untrackedVisible.length > 0 &&
      untrackedVisible.every((item) => isFileChecked(repo, item.path));
    const someUntrackedChecked = untrackedVisible.some((item) =>
      isFileChecked(repo, item.path),
    );

    return (
      <>
        {trackedVisible.length > 0 && (
          <div>
            <div className="mb-1 flex items-center gap-2 px-2 py-0.5">
              {!readOnly && (
                <ReviewCheckbox
                  checked={allTrackedChecked}
                  indeterminate={someTrackedChecked && !allTrackedChecked}
                  onChange={() => toggleChecked(repo, trackedVisible)}
                  label={msg("全选 {name} 变更文件", { name: repo.name })}
                />
              )}
              <span className="text-ui-xs font-medium tabular-nums text-muted">
                {readOnly
                  ? msg("变更文件 ({count})", { count: trackedAll.length })
                  : msg("变更文件（已选 {checked}/{total}）", {
                      checked: checkedTrackedCount,
                      total: trackedAll.length,
                    })}
              </span>
            </div>
            {renderFileRows(repo, trackedVisible)}
          </div>
        )}

        {untrackedVisible.length > 0 && (
          <div className={trackedVisible.length > 0 ? "mt-2 border-t border-line pt-2" : ""}>
            <div className="mb-1 flex items-center gap-2 px-2 py-0.5">
              {!readOnly && (
                <ReviewCheckbox
                  checked={allUntrackedChecked}
                  indeterminate={someUntrackedChecked && !allUntrackedChecked}
                  onChange={() => toggleChecked(repo, untrackedVisible)}
                  label={msg("全选 {name} 未进行版本管理的文件", { name: repo.name })}
                />
              )}
              <button
                type="button"
                onClick={() => toggleUntrackedCollapse(repo.relPath)}
                aria-expanded={!isUntrackedCollapsed}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:text-ink-strong"
              >
                <IconChevronRight
                  size={12}
                  className={`shrink-0 text-subtle transition-transform duration-150 ${
                    isUntrackedCollapsed ? "" : "rotate-90"
                  }`}
                />
                <span className="truncate text-ui font-medium text-ink-strong">
                  {msg("未进行版本管理的文件")}
                </span>
                <span className="shrink-0 text-ui-sm tabular-nums text-muted">
                  {msg("{count} 个文件", { count: untrackedVisible.length })}
                </span>
              </button>
            </div>
            {!isUntrackedCollapsed && renderFileRows(repo, untrackedVisible)}
          </div>
        )}
      </>
    );
  };

  const renderFileRows = (repo: RepoSummary, visibleFiles: UnifiedRepoFile[]) => (
    <div className="flex flex-col gap-px">
      {visibleFiles.map((item) => {
        const wsPath = item.file.workspaceRelPath || item.file.path;
        const normPath = normalizeReviewPath(wsPath);
        const readStatus =
          isHistoricalTurn || isCommitDiffView
            ? "unread"
            : getFileReadStatus(readEntriesMap?.[normPath], {
                worktreeHash: item.file.worktreeHash,
              });
        const fileKey = reviewFileKey(repo.relPath, item.path);
        const latestTurn = provenanceByFileKey.get(fileKey);
        const expanded = !isWide && inlineExpandedSet.has(fileKey);
        return (
          <FileChangeRow
            key={JSON.stringify([
              tab.id,
              activeCommitView?.commit.hash ?? activeTurn?.key ?? liveScope,
              repo.relPath,
              item.path,
            ])}
            itemKey={fileKey}
            item={item}
            hasDraft={liveGitScope && draftKeys.has(fileKey)}
            isWide={isWide}
            focused={focused?.repoRelPath === repo.relPath && focused?.filePath === item.path}
            rowSelected={rowSelection.selectedKeys.has(fileKey)}
            diffOpen={
              selectedTarget?.repo.relPath === repo.relPath &&
              selectedTarget?.file.path === item.path
            }
            expanded={expanded}
            checked={isFileChecked(repo, item.path)}
            readStatus={readStatus}
            latestTurn={latestTurn}
            readOnly={isTreeDiffView || merging(repo)}
            onRowClick={(event) => handleRowClick(repo, item, event)}
            onRowContextMenu={(event) => handleRowContextMenu(repo, item, event)}
            onOpenDiff={() => {
              setCommitTargetRepo(repo.relPath);
              setRowSelection(EMPTY_REVIEW_SELECTION);
              handleOpenDiff(repo, item.file);
            }}
            onJumpToFile={(newTab) => handleJumpToWorkspaceFile(wsPath, undefined, true, newTab)}
            onToggleCheck={() => toggleChecked(repo, [item])}
            onJumpToTurn={handleJumpToTurn}
          >
            {expanded && (
              <InlineGitDiffPreview
                tabId={tab.id}
                cwd={tab.cwd}
                repo={repo}
                file={item.file}
                stagedFile={item.stagedFile}
                unstagedFile={item.unstagedFile}
                sessionKey={sessionKey}
                loadDiff={item.loadDiff}
                loadDiffKey={item.loadDiffKey}
                readOnlySnapshot={isTreeDiffView || merging(repo)}
                fallbackContextSource={item.fallbackContextSource}
                onOpenFullDiff={() => handleOpenDiff(repo, item.file)}
                onJumpToFile={(line, newTab) =>
                  handleJumpToWorkspaceFile(wsPath, line, true, newTab)
                }
                onJumpToTurn={handleJumpToTurn}
                onAfterMutate={refreshGit}
              />
            )}
          </FileChangeRow>
        );
      })}
    </div>
  );

  const renderCommitBox = () => {
    if (!commitGroup) return null;
    const { repo, allFiles } = commitGroup;
    const commitMsg = commitDrafts[repo.relPath] ?? "";
    const isRepoBusy = busyRepo === repo.relPath;
    const isCommittingRepo = busyAction?.repo === repo.relPath && busyAction.kind === "commit";
    const genTask = commitGenTasks[repo.relPath];
    const isGeneratingRepo = genTask !== undefined;
    const genRetrying = (genTask?.retries ?? 0) > 0;
    const checkedFiles = allFiles.filter((item) => isFileChecked(repo, item.path));
    const checkedPaths = checkedFiles.map((item) => item.path);
    const checkedCount = checkedFiles.length;
    const mixedStagedFiles = findMixedStagedFiles(checkedFiles);
    const stagedByPath = new Map(repo.staged.map((f) => [f.path, f]));
    const unstagedByPath = new Map(repo.unstaged.map((f) => [f.path, f]));
    const rawBaseline = commitGenBaselines[repo.relPath];
    const activeBaseline =
      rawBaseline && rawBaseline.cwd === tab.cwd && rawBaseline.repoRelPath === repo.relPath
        ? rawBaseline
        : null;
    const commitStaleness =
      !isGeneratingRepo && commitMsg.trim().length > 0 && activeBaseline
        ? isCommitMessageStale(
            activeBaseline,
            checkedFiles.map((item) => {
              const stagedChange = stagedByPath.get(item.path);
              const unstagedChange = unstagedByPath.get(item.path);
              return {
                path: item.path,
                oldPath: stagedChange?.oldPath ?? unstagedChange?.oldPath ?? item.file.oldPath ?? null,
                status: item.file.status,
                hasStaged: Boolean(stagedChange),
                hasUnstaged: Boolean(unstagedChange),
                worktreeHash:
                  unstagedChange?.worktreeHash ??
                  stagedChange?.worktreeHash ??
                  item.file.worktreeHash ??
                  null,
                additions: item.additions,
                deletions: item.deletions,
              };
            }),
          )
        : null;
    const commitDisabled = isRepoBusy || checkedCount === 0 || !commitMsg.trim();
    const commitDisabledReason = isRepoBusy
      ? msg("正在提交或同步，请稍候")
      : checkedCount === 0
        ? msg("请先勾选至少一个变更文件")
        : !commitMsg.trim()
          ? msg("请先输入提交信息")
          : undefined;
    const commitError = commitErrors[repo.relPath] ?? null;
    const generateDisabled =
      !isGeneratingRepo && (isRepoBusy || checkedCount === 0 || !canLaunch);
    const generateTitle = genTask
      ? genRetrying
        ? msg("模型服务响应慢，CLI 正在自动重试（已重试 {retries} 次）· 点击取消", {
            retries: genTask.retries,
          })
        : msg("正在生成提交信息 · 点击取消")
      : isRepoBusy
        ? msg("正在提交或同步，请稍候")
        : checkedCount === 0
          ? msg("请先勾选至少一个变更文件")
          : !canLaunch
            ? unavailableReason
            : msg("AI 生成提交信息（使用临时后台会话根据已选变更生成）");
    const textareaRows = Math.min(5, Math.max(2, commitMsg.split("\n").length));
    const placeholder = isGeneratingRepo
      ? genRetrying
        ? msg("正在生成提交信息…（重试 {retries}）", { retries: genTask.retries })
        : msg("正在生成提交信息…")
      : snapshot && snapshot.repos.length > 1
        ? msg("提交到 {name}…", { name: repo.name })
        : msg("输入提交信息…");

    return (
      <div className="shrink-0 border-t border-line bg-canvas px-3 py-2.5">


        {dirtyRepoGroups.length > 1 && (
          <div
            role="tablist"
            aria-label={msg("提交目标仓库")}
            className="-mx-0.5 mb-2 flex items-center gap-1 overflow-x-auto px-0.5 [scrollbar-width:none]"
          >
            {dirtyRepoGroups.map((group) => {
              const active = group.repo.relPath === repo.relPath;
              const groupChecked = group.allFiles.filter((item) =>
                isFileChecked(group.repo, item.path),
              ).length;
              const groupGenerating = commitGenTasks[group.repo.relPath] !== undefined;
              return (
                <button
                  key={group.repo.relPath}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setCommitTargetRepo(group.repo.relPath)}
                  title={msg("提交到 {name}（{branch}）", {
                    name: group.repo.name,
                    branch: group.repo.branch,
                  })}
                  className={`inline-flex h-6 max-w-[180px] shrink-0 items-center gap-1.5 rounded-md px-2 text-ui-sm transition-colors ${
                    active
                      ? "bg-active font-medium text-ink-strong"
                      : "text-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  <span className="min-w-0 truncate">{group.repo.name}</span>
                  {groupGenerating ? (
                    <span className="spinner !h-2.5 !w-2.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <span className="shrink-0 text-ui-xs tabular-nums text-subtle">
                      {groupChecked}/{group.allFiles.length}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div className="relative rounded-[10px] bg-surface shadow-[inset_0_0_0_1px_var(--line-default)] transition-shadow focus-within:shadow-[inset_0_0_0_1px_var(--line-strong)]">
          <textarea
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            ref={(el) => {
              if (el) {
                commitTextareaRefs.current[repo.relPath] = el;
              } else {
                delete commitTextareaRefs.current[repo.relPath];
              }
            }}
            rows={textareaRows}
            value={commitMsg}
            onChange={(e) => {
              setCommitDraft(tab.id, repo.relPath, e.target.value);
              if (commitError) {
                setCommitErrors((prev) => {
                  const next = { ...prev };
                  delete next[repo.relPath];
                  return next;
                });
              }
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void runCommit(repo, checkedFiles);
              }
            }}
            aria-label={msg("{name} 提交信息", { name: repo.name })}
            placeholder={placeholder}
            className="block w-full resize-none bg-transparent px-2.5 py-2 pr-9 text-ui text-ink placeholder:text-subtle focus:outline-none"
          />
          <button
            type="button"
            disabled={generateDisabled}
            onClick={() => {
              if (isGeneratingRepo) {
                cancelCommitGeneration(tab.id, repo.relPath);
                showToast(msg("已取消生成提交信息"), "info");
              } else {
                handleGenerateCommitMessage(repo, checkedFiles);
              }
            }}
            title={generateTitle}
            aria-label={
              isGeneratingRepo
                ? msg("取消生成 {name} 提交信息", { name: repo.name })
                : msg("AI 生成 {name} 提交信息", { name: repo.name })
            }
            className={`group/gen absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md transition-colors disabled:opacity-40 ${
              isGeneratingRepo
                ? "text-ink hover:bg-hover"
                : "text-muted hover:bg-hover hover:text-ink"
            }`}
          >
            {isGeneratingRepo ? (
              <>
                <span className="spinner !h-3 !w-3 group-hover/gen:hidden" aria-hidden="true" />
                <IconX size={12} className="hidden group-hover/gen:block" />
              </>
            ) : (
              <IconSparkles size={13} />
            )}
          </button>
        </div>

        {commitStaleness?.stale && (
          <div className="mt-1.5 flex items-center justify-between gap-2 px-0.5 text-ui-xs text-warn">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <IconAlertTriangle size={12} className="shrink-0" />
              <span className="min-w-0 truncate">
                {commitStaleness.reason === "selection_changed"
                  ? msg("勾选文件在生成提交信息后有变动")
                  : msg("已选文件内容在生成提交信息后有更新")}
              </span>
            </span>
            {canLaunch && checkedCount > 0 && !isRepoBusy && (
              <button
                type="button"
                onClick={() => handleGenerateCommitMessage(repo, checkedFiles)}
                className="shrink-0 text-ui-xs font-medium text-warn underline-offset-2 transition-colors hover:underline"
              >
                {msg("重新生成")}
              </button>
            )}
          </div>
        )}

        {mixedStagedFiles.length > 0 && (
          <div className="mt-1.5 flex items-center gap-1.5 px-0.5 text-ui-xs text-muted">
            <IconAlertCircle size={12} className="shrink-0 text-subtle" />
            <span className="min-w-0 truncate">
              {msg("{count} 个文件同时含已暂存与未暂存修改，提交将包含整个文件改动", {
                count: mixedStagedFiles.length,
              })}
            </span>
          </div>
        )}

        {commitError && (
          <div role="alert" className="mt-2 flex items-start gap-1.5 rounded-[8px] bg-danger-soft px-2.5 py-1.5 text-ui-xs text-danger">
            <IconAlertCircle size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{commitError}</span>
            <button
              type="button"
              onClick={() =>
                setCommitErrors((prev) => {
                  const next = { ...prev };
                  delete next[repo.relPath];
                  return next;
                })
              }
              aria-label={msg("关闭")}
              className="shrink-0 rounded p-0.5 text-danger/80 transition-colors hover:bg-danger/15 hover:text-danger"
            >
              <IconX size={11} />
            </button>
          </div>
        )}

        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-ui-sm text-muted">
            <span className="truncate tabular-nums">
              {msg("已选 {checked}/{total}", { checked: checkedCount, total: allFiles.length })}
            </span>
            <KbdChip className="hidden @[300px]:inline-flex">⌘↩</KbdChip>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={commitDisabled || repo.detached}
              title={
                repo.detached
                  ? msg("HEAD 处于分离状态，无法推送")
                  : commitDisabledReason
              }
              onClick={() =>
                setGitDialog({
                  kind: "push",
                  repo,
                  commit: {
                    paths: checkedPaths,
                    message: commitMsg,
                    reviewedSnapshot: tab.cwd
                      ? buildPreCommitReviewedSnapshot(tab.cwd, repo, checkedFiles)
                      : undefined,
                    mixedCount: mixedStagedFiles.length,
                  },
                })
              }
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-default bg-surface-2 px-2.5 text-ui-sm font-medium text-ink-strong transition-colors hover:bg-hover disabled:opacity-50"
            >
              <span>{msg("提交并推送")}</span>
            </button>
            <button
              type="button"
              disabled={commitDisabled}
              title={commitDisabledReason}
              aria-busy={isCommittingRepo}
              onClick={() => void runCommit(repo, checkedFiles)}
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-ui-sm font-medium text-accent-ink transition-colors hover:opacity-90 disabled:bg-surface disabled:text-subtle disabled:shadow-[inset_0_0_0_1px_var(--line)] disabled:opacity-100 disabled:hover:opacity-100"
            >
              {isCommittingRepo && (
                <span className="spinner !h-2.5 !w-2.5 !border-accent-ink !border-t-transparent" aria-hidden="true" />
              )}
              <span className="tabular-nums">{msg("提交 ({count})", { count: checkedCount })}</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderGitTree = (hidden = false) => (
    <div
      hidden={hidden}
      style={showSplitDiff ? { width: listWidth, maxWidth: `calc(100% - ${MIN_DIFF_WIDTH}px)` } : undefined}
      className={
        hidden
          ? "hidden"
          : `@container relative flex min-h-0 flex-col bg-canvas ${
              showSplitDiff ? "shrink-0 border-r border-line" : "min-w-0 flex-1"
            }`
      }
    >
      {showSplitDiff && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={msg("调整文件列表宽度")}
          onMouseDown={(event) => {
            if (!rootRef.current) return;
            const max = Math.max(220, Math.min(640, rootRef.current.clientWidth - MIN_DIFF_WIDTH));
            startColumnDrag(event, {
              startWidth: Math.min(listWidth, max),
              direction: 1,
              min: 220,
              max,
              onChange: (width) => setDragListWidth(width),
              onEnd: (width, _overshoot, moved) => {
                setDragListWidth(null);
                if (moved) setReviewListWidth(width);
              },
            });
          }}
          onDoubleClick={() => setReviewListWidth(300)}
          className="group absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize"
        >
          <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-line-strong" />
        </div>
      )}

      {/* Compact filter bar: only while searching / filtering. */}
      {(searchOpen || searchQuery || onlyChangedRepos) && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2.5 py-1.5">
          <div className="relative min-w-0 flex-1">
            <IconSearch
              size={12}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle"
            />
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              type="text"
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch();
                }
              }}
              placeholder={msg("过滤文件 / 路径 / 仓库…")}
              aria-label={msg("过滤变更文件")}
              className="h-7 w-full rounded-[8px] bg-surface pl-7 pr-6 text-ui-sm text-ink shadow-[inset_0_0_0_1px_var(--line-default)] placeholder:text-subtle focus:shadow-[inset_0_0_0_1px_var(--line-strong)] focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label={msg("清空搜索")}
                className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-ink"
              >
                <IconX size={11} />
              </button>
            )}
          </div>

          {!isTreeDiffView && (snapshot?.repos.length ?? 0) > 1 && (
            <button
              type="button"
              onClick={() => setOnlyChangedRepos((v) => !v)}
              aria-pressed={onlyChangedRepos}
              title={msg("仅显示有变更的仓库")}
              className={`h-7 shrink-0 rounded-md px-2 text-ui-xs font-medium transition-colors ${
                onlyChangedRepos
                  ? "bg-active text-ink-strong"
                  : "text-muted hover:bg-hover hover:text-ink"
              }`}
            >
              {msg("仅变更")}
            </button>
          )}
        </div>
      )}

      {/* File list */}
      <div
        ref={listScrollRef}
        className={`relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden ${
          isMultiRepo ? "px-2.5 py-2.5" : "px-1.5 py-1.5"
        } ${isMarqueeDragging ? "select-none" : ""}`}
        onKeyDown={handleListKeyDown}
        onMouseDown={handleListMouseDown}
        onClick={handleListBlankClick}
      >
        {snapshot && snapshotError && !isTreeDiffView && (
          <div role="alert" className="mb-2 flex items-start justify-between gap-2 rounded-[8px] bg-danger-soft px-2.5 py-2 text-ui-xs text-danger">
            <div className="flex min-w-0 items-start gap-1.5">
              <IconAlertCircle size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{msg("刷新仓库状态失败：{error}", { error: snapshotError })}</span>
            </div>
            <button
              type="button"
              onClick={() => void refreshGit()}
              className="shrink-0 rounded px-1.5 py-0.5 font-medium transition-colors hover:bg-danger/15"
            >
              {msg("重试")}
            </button>
          </div>
        )}
        {!tab.cwd ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1.5 px-4 text-center">
            <IconGitBranch size={20} className="text-subtle" />
            <span className="text-ui text-muted">{msg("请先选择工作区文件夹")}</span>
          </div>
        ) : snapshotError && !snapshot && !isTreeDiffView ? (
          <div role="alert" className="m-1 flex items-start justify-between gap-2 rounded-[8px] bg-danger-soft p-2.5 text-ui-sm text-danger">
            <div className="flex min-w-0 items-start gap-2">
              <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{msg("扫描仓库失败：{error}", { error: snapshotError })}</span>
            </div>
            <button
              type="button"
              onClick={() => void refreshGit()}
              className="shrink-0 rounded-md px-2 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/15"
            >
              {msg("重试")}
            </button>
          </div>
        ) : !snapshot && !isTreeDiffView ? (
          <div className="flex h-32 items-center justify-center gap-2 text-ui-sm text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>{msg("正在扫描工作区仓库…")}</span>
          </div>
        ) : repoEntries.length === 0 ? (
          <div className="flex h-44 flex-col items-center justify-center gap-2 px-4 text-center text-ui-sm text-muted">
            <IconGitBranch size={20} className="text-subtle" />
            <span>
              {filterEmptyMessage ??
                (snapshot && snapshot.repos.length === 0
                  ? msg("当前目录及子目录中未检测到 Git 仓库。")
                  : msg("没有匹配的仓库或文件变更。"))}
            </span>

          </div>
        ) : (
          <div ref={listContentRef} className={isMultiRepo ? "flex flex-col gap-2" : "flex flex-col"}>
            {repoReorder.displayEntries.map(({ repo, allFiles, visibleFiles }, index) => {
              const isCollapsed = isMultiRepo && collapsedRepos[repo.relPath] === true;
              return (
                <section
                  key={repo.relPath}
                  aria-label={repo.name}
                  onMouseDown={isMultiRepo ? (event) => {
                    if (event.target === event.currentTarget) repoReorder.onMouseDown(event, index);
                  } : undefined}
                  className={repoReorder.draggingPath === repo.relPath
                    ? "reorder-slot rounded-[10px] [&>*:first-child]:invisible [&>*:not(:first-child)]:hidden"
                    : isMultiRepo ? "repo-card rounded-[13px] border border-line bg-surface/50" : ""}
                >
                  {renderRepoHeader(repo, allFiles, index, isCollapsed)}

                  {!hidden && !isTreeDiffView && merging(repo) && (
                    <MergePanel key={repo.absPath + repo.mergeHead} cwd={tab.cwd}
                      repo={repo} refresh={refreshGit} />
                  )}
                  {repo.error && (
                    <div
                      role="alert"
                      className={
                        isMultiRepo
                          ? "border-t border-danger/25 bg-danger-soft px-2.5 py-1.5 font-mono text-code-sm text-danger"
                          : "mx-2 mb-1 rounded-md bg-danger-soft px-2 py-1 font-mono text-code-sm text-danger"
                      }
                    >
                      {repo.error}
                    </div>
                  )}
                  {liveGitScope && pullErrors[repo.relPath] && (
                    <div
                      role="alert"
                      className={
                        isMultiRepo
                          ? "flex items-start justify-between gap-2 border-t border-danger/25 bg-danger-soft px-2.5 py-1.5 text-ui-xs text-danger"
                          : "mx-2 mb-1 flex items-start justify-between gap-2 rounded-md bg-danger-soft px-2.5 py-1.5 text-ui-xs text-danger"
                      }
                    >
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                        {msg("拉取失败：{error}", { error: pullErrors[repo.relPath] })}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setPullErrors((prev) => {
                            const next = { ...prev };
                            delete next[repo.relPath];
                            return next;
                          })
                        }
                        aria-label={msg("关闭")}
                        className="shrink-0 rounded p-0.5 text-danger/80 transition-colors hover:bg-danger/15 hover:text-danger"
                      >
                        <IconX size={11} />
                      </button>
                    </div>
                  )}

                  {!isCollapsed && visibleFiles.some(item => item.file.status !== "conflicted") && (
                    <div
                      className={
                        isMultiRepo
                          ? "border-t border-line/60 px-1.5 py-1.5"
                          : "border-t border-line/60 pt-1.5"
                      }
                    >
                      {renderRepoFilesBody(repo, allFiles.filter(f => f.file.status !== "conflicted"),
                        visibleFiles.filter(f => f.file.status !== "conflicted"))}
                    </div>
                  )}

                  {!isMultiRepo && visibleFiles.length === 0 && !merging(repo) && !repo.error && (
                    <div className="flex flex-col items-center justify-center gap-1.5 border-t border-line/60 px-4 py-12 text-center text-ui-sm text-muted">
                      <span>
                        {allFiles.length === 0
                          ? msg("工作区干净，暂无未提交改动")
                          : msg("没有匹配的变更文件")}
                      </span>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
        {repoReorder.overlay}
        {marqueeRect && (
          <div
            data-review-marquee=""
            aria-hidden="true"
            style={{
              left: marqueeRect.left,
              top: marqueeRect.top,
              width: marqueeRect.width,
              height: marqueeRect.height,
            }}
            className="pointer-events-none absolute z-20 rounded-[6px] border border-blue/70 bg-blue/12"
          />
        )}
      </div>

      {/* Docked CommitBox (live working-tree views only) */}
      {liveGitScope && renderCommitBox()}
    </div>
  );

  const activeTurnIdx = activeTurn
    ? sessionTurns.findIndex((t) => t.key === activeTurn.key)
    : -1;

  const iconButtonClass = (active = false) =>
    `flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
      active ? "bg-active text-ink" : "text-muted"
    }`;

  const segTabClass = (active: boolean) =>
    `inline-flex h-full items-center gap-1.5 rounded-[6px] px-2.5 text-ui-sm font-medium transition-colors ${
      active ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
    }`;

  const isSessionTabSelected =
    !isCommitDiffView && !isHistoricalTurn && liveScope === "session" && !editGroupId;
  const isAllTabSelected = !isCommitDiffView && !isHistoricalTurn && liveScope === "all";
  const showRepoSearch = !showSessionEdits && reviewViewMode === "repo";
  const showReadProgress =
    !isCommitDiffView &&
    !activeTurn &&
    !showSessionEdits &&
    reviewViewMode === "repo" &&
    readSummary.totalCount > 0;

  return (
    <div ref={rootRef} className="review-page @container relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* Unified context bar: turn chip + scope + read progress | search, view mode, checkpoints, refresh */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <div className="flex min-w-0 items-center gap-2">
          {/* Removable commit snapshot chip */}
          {activeCommitView && (
            <div className="inline-flex h-7 min-w-0 max-w-[220px] shrink items-center rounded-[8px] bg-blue-soft pl-2 pr-0.5 text-ui-sm font-medium text-blue">
              <button
                type="button"
                onClick={() => {
                  const freshRepo =
                    snapshotRepoByRel.get(
                      normalizeReviewPath(activeCommitView.repo.relPath) || ".",
                    ) ?? activeCommitView.repo;
                  setGitDialog({
                    kind: "history",
                    repo: freshRepo,
                    initialHash: activeCommitView.commit.hash,
                  });
                }}
                title={msg("返回提交历史：{subject}", {
                  subject: activeCommitView.commit.subject,
                })}
                className="inline-flex min-w-0 cursor-pointer items-center gap-1 hover:opacity-85"
              >
                <IconGitCommit size={12} className="shrink-0" />
                <span className="shrink-0 font-mono text-ui-xs">
                  {activeCommitView.commit.shortHash}
                </span>
                <span className="min-w-0 truncate">{activeCommitView.commit.subject}</span>
              </button>
              <button
                type="button"
                onClick={handleExitCommitView}
                title={msg("退出提交视图，返回工作区改动")}
                aria-label={msg("退出提交视图")}
                className="ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] transition-colors hover:bg-blue-soft"
              >
                <IconX size={11} />
              </button>
            </div>
          )}

          {/* Removable historical turn chip */}
          {activeTurn && (
            <div ref={turnMenuRef} className="relative shrink-0">
              <div className="inline-flex h-7 items-center rounded-[8px] bg-blue-soft pl-2 pr-0.5 text-ui-sm font-medium text-blue">
                <button
                  type="button"
                  onClick={() => {
                    if (sessionTurns.length > 1) setTurnMenuOpen((v) => !v);
                  }}
                  aria-haspopup={sessionTurns.length > 1 ? "menu" : undefined}
                  aria-expanded={sessionTurns.length > 1 ? turnMenuOpen : undefined}
                  title={
                    activeTurn.promptPreview
                      ? msg("第 {turn} 轮：{preview}", {
                          turn: activeTurn.turnIndex + 1,
                          preview: activeTurn.promptPreview,
                        })
                      : msg("第 {turn} 轮快照", { turn: activeTurn.turnIndex + 1 })
                  }
                  className={`inline-flex items-center gap-1 ${
                    sessionTurns.length > 1 ? "cursor-pointer hover:opacity-85" : "cursor-default"
                  }`}
                >
                  <IconHistory size={12} className="shrink-0" />
                  <span className="whitespace-nowrap">{msg("第 {turn} 轮快照", { turn: activeTurn.turnIndex + 1 })}</span>
                  {sessionTurns.length > 1 && <IconChevronDown size={11} className="opacity-75" />}
                </button>
                <button
                  type="button"
                  onClick={handleExitHistoricalTurn}
                  title={msg("退出单轮视图，返回实时改动")}
                  aria-label={msg("退出单轮视图")}
                  className="ml-0.5 flex h-5 w-5 items-center justify-center rounded-[6px] transition-colors hover:bg-blue-soft"
                >
                  <IconX size={11} />
                </button>
              </div>

              {turnMenuOpen && sessionTurns.length > 1 && (
                <div
                  role="menu"
                  aria-label={msg("选择历史轮次")}
                  className="popover-panel absolute left-0 top-8 z-30 flex max-h-[300px] w-[280px] flex-col overflow-hidden"
                >
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-2.5 py-1.5">
                    <span className="min-w-0 truncate text-ui-xs text-muted">
                      {activeTurn.promptPreview || msg("第 {turn} 轮快照", { turn: activeTurn.turnIndex + 1 })}
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={activeTurnIdx <= 0}
                        onClick={() => {
                          const prev = sessionTurns[activeTurnIdx - 1];
                          if (prev) {
                            setActiveTurnKey(prev.key);
                            resetOpenDiffState();
                          }
                        }}
                        title={msg("上一轮")}
                        aria-label={msg("上一轮")}
                        className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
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
                            resetOpenDiffState();
                          }
                        }}
                        title={msg("下一轮")}
                        aria-label={msg("下一轮")}
                        className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
                      >
                        ›
                      </button>
                    </div>
                  </div>
                  <div className="flex min-h-0 flex-col gap-px overflow-y-auto p-1.5">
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
                            resetOpenDiffState();
                          }}
                          className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-sm transition-colors ${
                            isCurrent ? "bg-active font-medium text-ink-strong" : "text-ink hover:bg-hover"
                          }`}
                        >
                          <span className="shrink-0 whitespace-nowrap">{msg("第 {turn} 轮", { turn: turn.turnIndex + 1 })}</span>
                          <span className="min-w-0 flex-1 truncate text-muted">
                            {turn.promptPreview || msg("{count} 个文件", { count: turn.files.length })}
                          </span>
                          <span className="shrink-0 text-ui-xs tabular-nums text-subtle">
                            {turn.files.length}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {showSessionEdits && editGroupId && (
            <span className="shrink-0 rounded-[8px] bg-blue-soft px-2 py-1 text-ui-sm font-medium text-blue">
              {msg("本轮编辑")}
            </span>
          )}

          {/* Scope segmented control: [本会话 N | 全部 M] */}
          <div
            role="tablist"
            aria-label={msg("审查范围切换")}
            className="seg-track inline-flex h-7 shrink-0 items-center p-0.5"
          >
            <SelectionThumb value={isSessionTabSelected ? "session" : isAllTabSelected ? "all" : ""} />
            <button
              type="button"
              role="tab"
              aria-selected={isSessionTabSelected}
              onClick={() => handleSelectLiveScope("session")}
              title={msg("查看本会话修改过的文件（含命令与子智能体改动）")}
              className={segTabClass(isSessionTabSelected)}
            >
              <span className="whitespace-nowrap">{msg("本会话")}</span>
              {sessionScopeCount > 0 && (
                <span
                  className="text-ui-xs tabular-nums text-muted"
                >
                  {sessionScopeCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isAllTabSelected}
              onClick={() => handleSelectLiveScope("all")}
              title={msg("查看当前工作区全部未提交 Git 改动")}
              className={segTabClass(isAllTabSelected)}
            >
              <span className="whitespace-nowrap">{msg("全部")}</span>
              {allScopeCount > 0 && (
                <span
                  className="text-ui-xs tabular-nums text-muted"
                >
                  {allScopeCount}
                </span>
              )}
            </button>
          </div>

          {/* Inline read progress */}
          {showReadProgress && (
            <span
              className="hidden shrink-0 items-center gap-1 whitespace-nowrap text-ui-xs tabular-nums text-subtle @[360px]:inline-flex"
              title={
                readSummary.updatedCount > 0
                  ? msg("{count} 个已读文件有新改动", { count: readSummary.updatedCount })
                  : msg("文件已读进度")
              }
            >
              <span>
                {msg("已读 {read}/{total}", {
                  read: readSummary.readCount,
                  total: readSummary.totalCount,
                })}
              </span>
              {readSummary.updatedCount > 0 && (
                <span className="h-1.5 w-1.5 rounded-full bg-warn" aria-hidden="true" />
              )}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {liveGitScope && (snapshot?.repos.length ?? 0) > 0 && (
            <button
              type="button"
              disabled={Boolean(busyRepo)}
              onClick={() => setGitDialog({ kind: "create" })}
              title={msg("新建分支")}
              aria-label={msg("新建分支")}
              className={iconButtonClass(false)}
            >
              <IconGitBranchPlus size={15} />
            </button>
          )}
          {showRepoSearch && (
            <button
              type="button"
              onClick={() => {
                if (searchOpen || searchQuery || onlyChangedRepos) closeSearch();
                else setSearchOpen(true);
              }}
              aria-pressed={searchOpen || Boolean(searchQuery) || onlyChangedRepos}
              title={msg("过滤文件")}
              aria-label={msg("过滤文件")}
              className={iconButtonClass(searchOpen || Boolean(searchQuery) || onlyChangedRepos)}
            >
              <IconSearch size={13} />
            </button>
          )}

          {!showSessionEdits && (
            <div className="inline-flex items-center gap-0.5" role="group" aria-label={msg("视图模式")}>
              <button
                type="button"
                aria-pressed={reviewViewMode === "repo"}
                onClick={() => updateSettings({ reviewViewMode: "repo" })}
                title={msg("仓库视图")}
                aria-label={msg("仓库视图")}
                className={iconButtonClass(reviewViewMode === "repo")}
              >
                <IconFolderTree size={13.5} />
              </button>
              <button
                type="button"
                aria-pressed={reviewViewMode === "files"}
                onClick={() => updateSettings({ reviewViewMode: "files" })}
                title={msg("简洁文件视图")}
                aria-label={msg("简洁文件视图")}
                className={iconButtonClass(reviewViewMode === "files")}
              >
                <IconList size={13.5} />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setCheckpointsOpen((v) => !v)}
            aria-expanded={checkpointsOpen}
            title={msg("会话检查点与恢复")}
            aria-label={msg("会话检查点")}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-hover hover:text-ink ${
              checkpointsOpen ? "bg-active text-ink" : "text-muted"
            }`}
          >
            <IconHistory size={13} />
            {allCheckpoints.length > 0 && (
              <span className="text-ui-xs tabular-nums">{allCheckpoints.length}</span>
            )}
          </button>

          <button
            type="button"
            disabled={refreshing || !tab.cwd}
            onClick={refreshGit}
            title={msg("刷新状态")}
            aria-label={msg("刷新状态")}
            className={iconButtonClass()}
          >
            <IconRefresh size={13} className={refreshing ? "animate-spin" : ""} />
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
          onRestored={refreshGit}
        />
      )}

      {(isTreeDiffView || showSessionEdits || reviewViewMode === "files" || (!isWide && selectedTarget)) &&
        snapshot?.repos.some(merging) && !isHistoricalTurn && !isCommitDiffView && (
          <div className="max-h-[35%] shrink-0 overflow-auto pt-2">
            {snapshot.repos.filter(merging).map(repo =>
              <MergePanel key={repo.absPath + repo.mergeHead} compact cwd={tab.cwd}
                repo={repo} refresh={refreshGit} />)}
          </div>
        )}
      {snapshot && !isHistoricalTurn && !isCommitDiffView && <RecoveredMergeDrafts repos={snapshot.repos}/>}
      {liveGitScope && reviewViewMode === "repo" && detachedDrafts.length > 0 && (
        <div className="flex max-h-24 shrink-0 flex-col overflow-auto px-2">
          {detachedDrafts.map(({ repo, file }) => (
            <button
              type="button"
              key={reviewFileKey(repo.relPath, file.path)}
              className="flex min-w-0 items-center gap-2 rounded px-2 py-1 text-ui-sm hover:bg-hover"
              onClick={() => handleOpenDiff(repo, file)}
            >
              <span className="shrink-0 text-blue">{msg("未保存")}</span>
              <span className="truncate">{file.workspaceRelPath || file.path}</span>
            </button>
          ))}
        </div>
      )}
      {/* Main Body */}
      {showSessionEdits ? (
        <SessionChangesView
          key={editGroupId ?? "session"}
          files={editGroupFiles ?? sessionFiles}
          onJumpToFile={(filePath, newTab) => handleJumpToWorkspaceFile(filePath, undefined, false, newTab)}
          reveal={sessionReveal}
        />
      ) : reviewViewMode === "files" ? (
        <FlatReviewFilesView
          key={tab.cwd || tab.id}
          cwd={tab.cwd}
          snapshot={snapshot}
          refreshing={refreshing}
          snapshotError={isTreeDiffView ? null : snapshotError}
          onRefresh={refreshGit}
          onJumpToFile={(workspaceRelPath, line, newTab) =>
            handleJumpToWorkspaceFile(workspaceRelPath, line, true, newTab)
          }
          revealKey={flatReveal?.key ?? null}
          revealSeq={flatReveal?.seq ?? 0}
          onSwitchToSession={() => handleSelectLiveScope("session")}
          sessionFileCount={sessionScopeCount}
          entriesOverride={activeFlatEntries}
          emptyMessage={filterEmptyMessage}
          sessionKey={sessionKey}
          tabId={tab.id}
          readOnlySnapshot={isTreeDiffView}
          onJumpToTurn={handleJumpToTurn}
        />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1">
          {renderGitTree(!isWide && Boolean(selectedTarget))}
          {selectedTarget && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <GitDiffViewer
                cwd={tab.cwd}
                repo={selectedTarget.repo}
                file={selectedTarget.file}
                draftOnly={selectedTarget.draftOnly}
                stagedFile={selectedTarget.stagedFile}
                unstagedFile={selectedTarget.unstagedFile}
                isWide={isWide}
                showBackButton={!isWide}
                onBack={!isWide ? handleCloseDiff : undefined}
                onClose={handleCloseDiff}
                onJumpToFile={(line, newTab) =>
                  handleJumpToWorkspaceFile(
                    selectedTarget.file.workspaceRelPath,
                    line,
                    true,
                    newTab,
                  )
                }
                onOpenFullscreen={!isWide && !fullscreen ? onRequestFullscreen : undefined}
                onAfterMutate={refreshGit}
                tabId={tab.id}
                sessionKey={sessionKey}
                loadDiff={selectedTarget.loadDiff}
                loadDiffKey={selectedTarget.loadDiffKey}
                readOnlySnapshot={isTreeDiffView || merging(selectedTarget.repo)}
                fallbackContextSource={selectedTarget.fallbackContextSource}
                onJumpToTurn={handleJumpToTurn}
              />
            </div>
          )}
        </div>
      )}

      {/* Git branch / push dialogs live at the pane root so they also work from
          the flat files view and standalone diff view. */}
      {liveGitScope && branchMenu && tab.cwd && (
        <GitBranchMenu
          cwd={tab.cwd}
          repo={branchMenu.repo}
          anchor={branchMenu.anchor}
          aiBusy={aiBusy}
          onClose={() => setBranchMenu(null)}
          onSwitched={() => {
            setBranchMenu(null);
            afterBranchChanged();
          }}
          onRequestMerge={() => {
            setBranchMenu(null);
            setGitDialog({ kind: "merge", repo: branchMenu.repo });
          }}
          onRequestCreate={(name) => {
            setBranchMenu(null);
            setGitDialog({ kind: "create", repo: branchMenu.repo, name });
          }}
        />
      )}

      {liveGitScope && gitDialog?.kind === "create" && tab.cwd && (
        <GitCreateBranchDialog
          cwd={tab.cwd}
          repos={snapshot?.repos ?? []}
          initialRepo={gitDialog.repo}
          initialName={gitDialog.name}
          aiBusy={aiBusy}
          onClose={() => setGitDialog(null)}
          onChanged={afterBranchChanged}
        />
      )}

      {liveGitScope && (gitDialog?.kind === "merge" || gitDialog?.kind === "pull") && tab.cwd && (
        <GitMergeDialog
          cwd={tab.cwd}
          repo={gitDialog.repo}
          pull={gitDialog.kind === "pull"}
          aiBusy={aiBusy}
          onClose={() => setGitDialog(null)}
          onChanged={afterBranchChanged}
        />
      )}

      {gitDialog?.kind === "history" && tab.cwd && (
        <GitCommitHistoryDialog
          key={`${gitDialog.repo.relPath}::${gitDialog.initialHash ?? ""}`}
          cwd={tab.cwd}
          tabId={tab.id}
          repo={gitDialog.repo}
          aiBusy={aiBusy}
          initialHash={gitDialog.initialHash ?? null}
          onClose={() => setGitDialog(null)}
          onChanged={() => {
            setActiveCommitView(null);
            afterBranchChanged();
          }}
          onJumpToFile={(workspaceRelPath, line, newTab) =>
            handleJumpToWorkspaceFile(workspaceRelPath, line, true, newTab)
          }
          onOpenInReview={handleOpenCommitInReview}
        />
      )}

      {liveGitScope && gitDialog?.kind === "push" && tab.cwd && (
        <GitPushDialog
          cwd={tab.cwd}
          repo={gitDialog.repo}
          commit={gitDialog.commit}
          onClose={() => setGitDialog(null)}
          onSnapshotRefreshed={(freshSnapshot) => {
            if (activeCwdRef.current !== tab.cwd) return;
            setSnapshot(freshSnapshot);
            setCommitSelection((prev) => retainCommitFiles(prev, freshSnapshot.repos));
            setSnapshotError(null);
            publishGitChangedCount(tab.cwd, freshSnapshot);
            publishGitFileStatusesFromSnapshot(tab.cwd, freshSnapshot);
          }}
          onCommitted={
            gitDialog.commit
              ? () => {
                  const { paths } = gitDialog.commit!;
                  setCommitDraft(tab.id, gitDialog.repo.relPath, "");
                  clearCheckedPaths(gitDialog.repo, paths);
                }
              : undefined
          }
          onDone={() => void refreshGit()}
        />
      )}
      {commitDriftDialog && (
        <GitModal
          title={msg("提交前检测到文件变化")}
          icon={<IconAlertTriangle size={17} className="text-warn" />}
          width={440}
          busy={Boolean(busyRepo)}
          onClose={() => setCommitDriftDialog(null)}
          footer={
            <>
              <button
                type="button"
                className="git-btn git-btn-ghost"
                onClick={() => {
                  const dialog = commitDriftDialog;
                  setCommitDriftDialog(null);
                  const firstModified = dialog.drift.modifiedPaths[0];
                  if (firstModified && dialog.freshRepo) {
                    const freshFile = mergeRepoFiles(dialog.freshRepo).find(
                      (item) => item.path === firstModified,
                    );
                    if (freshFile) {
                      handleOpenDiff(dialog.freshRepo, freshFile.file);
                    }
                  }
                }}
              >
                {msg("取消并查看最新改动")}
              </button>
              <button
                type="button"
                className="git-btn git-btn-primary"
                disabled={!commitDriftDialog.freshRepo || commitDriftDialog.overridePaths.length === 0}
                onClick={() => {
                  const dialog = commitDriftDialog;
                  setCommitDriftDialog(null);
                  if (!dialog.freshRepo || dialog.overridePaths.length === 0) return;
                  void executeCommit(dialog.freshRepo, dialog.overridePaths, dialog.message);
                }}
              >
                {msg("仍按最新内容提交")}
              </button>
            </>
          }
        >
          <p className="text-ui-sm text-ink">
            {msg("以下勾选文件在你查看后发生了变化，请确认是否仍按最新内容提交。")}
          </p>
          {commitDriftDialog.drift.repoMissing && (
            <div className="git-note git-note-error">
              {msg("目标仓库在当前工作区中已不可用，请刷新后重试。")}
            </div>
          )}
          {commitDriftDialog.drift.branchChanged && commitDriftDialog.drift.freshBranch && (
            <div className="git-note git-note-warn">
              <IconAlertTriangle size={13} className="mt-px shrink-0" />
              <span>
                {msg("当前分支已从 {from} 变为 {to}。", {
                  from: commitDriftDialog.drift.previousBranch,
                  to: commitDriftDialog.drift.freshBranch,
                })}
              </span>
            </div>
          )}
          {commitDriftDialog.drift.items.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-md bg-surface px-2.5 py-2 shadow-[inset_0_0_0_1px_var(--line)]">
              <ul className="space-y-1 font-mono text-ui-xs">
                {commitDriftDialog.drift.items.slice(0, 12).map((item) => (
                  <li key={`${item.kind}-${item.path}`} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-ink-strong">{item.path}</span>
                    <span className={item.kind === "modified" ? "shrink-0 text-warn" : "shrink-0 text-danger"}>
                      {item.kind === "modified" ? msg("已更新") : msg("已消失或已提交")}
                    </span>
                  </li>
                ))}
                {commitDriftDialog.drift.items.length > 12 && (
                  <li className="text-subtle">
                    {msg("… 另 {count} 个文件", { count: commitDriftDialog.drift.items.length - 12 })}
                  </li>
                )}
              </ul>
            </div>
          )}
          {commitDriftDialog.mixedCount > 0 && (
            <div className="git-note git-note-info">
              <IconAlertCircle size={13} className="mt-px shrink-0" />
              <span>
                {msg("{count} 个文件同时含已暂存与未暂存修改，提交将包含整个文件改动", {
                  count: commitDriftDialog.mixedCount,
                })}
              </span>
            </div>
          )}
        </GitModal>
      )}
      {contextMenu && contextMenuModel && (
        <ReviewContextMenu
          anchorX={contextMenu.x}
          anchorY={contextMenu.y}
          model={contextMenuModel}
          rootEl={rootRef.current}
          scrollEl={listScrollRef.current}
          triggerEl={contextMenu.triggerEl}
          onClose={handleCloseContextMenu}
          onViewDiff={(item) => {
            setCommitTargetRepo(item.repoRelPath);
            handleOpenDiff(item.repo, item.file);
          }}
          onJumpToSource={(item, newTab) =>
            handleJumpToWorkspaceFile(item.workspaceRelPath, undefined, true, newTab)
          }
          onCopyPaths={(items) => void handleCopyItemPaths(items)}
          onToggleCommit={handleBulkToggleCommit}
          onRequestDiscard={(items) =>
            setConfirmDialog({ kind: "discard", items, triggerEl: contextMenu.triggerEl })
          }
          onRequestDelete={(items) =>
            setConfirmDialog({ kind: "delete", items, triggerEl: contextMenu.triggerEl })
          }
        />
      )}

      {confirmDialog && (
        <ReviewFileActionModal
          kind={confirmDialog.kind}
          items={confirmDialog.items}
          isMultiRepoWorkspace={(snapshot?.repos.length ?? 0) > 1}
          busy={confirmBusy}
          onClose={handleCloseConfirmDialog}
          onConfirm={() => void handleConfirmFileAction()}
        />
      )}
    </div>
  );
}
