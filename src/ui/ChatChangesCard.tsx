import { useMemo, useState } from "react";
import { useApp } from "../app-store";
import { formatDisplayPath } from "../git/path-format";
import type { TurnRecord } from "../review/types";
import type { ChangedFileSummary } from "./ChangesDrawer";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconChevronDown, IconChevronRight, IconFileDiff } from "./Icons";

export interface ChatChangesCardProps {
  files: ChangedFileSummary[];
  tabId: string;
  /** Real captured turn record (when available); falls back to tool-derived `files` otherwise. */
  turnRecord?: TurnRecord | null;
  /** Optional hook called right before opening Review so MessageList can save reading position. */
  onBeforeJump?: () => void;
}

interface CardFileRow {
  key: string;
  jumpPath: string;
  fileName: string;
  dirPath: string;
  added: number | null;
  removed: number | null;
  isBinary: boolean;
  status?: "added" | "deleted" | "modified" | "renamed";
  pending: boolean;
}

export function ChatChangesCard({
  files,
  tabId,
  turnRecord,
  onBeforeJump,
}: ChatChangesCardProps) {
  const [expanded, setExpanded] = useState(false);
  const { openReviewInWorkbench } = useApp.getState();

  const hasRealTurn = Boolean(turnRecord && turnRecord.files.length > 0);

  const rows = useMemo<CardFileRow[]>(() => {
    if (turnRecord && turnRecord.files.length > 0) {
      return turnRecord.files.map((file) => {
        const jumpPath = file.workspaceRelPath || file.path;
        const formatted = formatDisplayPath(jumpPath);
        return {
          key: `${file.repoRelPath}::${file.path}`,
          jumpPath,
          fileName: formatted.fileName,
          dirPath: formatted.compactDir,
          added: file.additions,
          removed: file.deletions,
          isBinary: file.isBinary,
          status: file.status,
          pending: turnRecord.status === "running",
        };
      });
    }
    return files.map((file) => ({
      key: file.filePath,
      jumpPath: file.relPath || file.filePath,
      fileName: file.fileName,
      dirPath: file.dirPath,
      added: file.added,
      removed: file.removed,
      isBinary: false,
      pending: file.pending,
    }));
  }, [files, turnRecord]);

  const totals = useMemo(
    () =>
      rows.reduce(
        (acc, row) => ({
          added: acc.added + (row.added ?? 0),
          removed: acc.removed + (row.removed ?? 0),
        }),
        { added: 0, removed: 0 },
      ),
    [rows],
  );

  if (rows.length === 0) return null;

  const openTurnReview = (filePath?: string) => {
    onBeforeJump?.();
    openReviewInWorkbench({
      tabId,
      filePath,
      turnKey: hasRealTurn && turnRecord ? turnRecord.key : undefined,
      source: "turn",
      scopeHint: hasRealTurn && turnRecord ? "turn" : "session",
    });
  };

  return (
    <div className="mt-3 overflow-hidden rounded-[12px] border border-line bg-surface-2">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-ink"
        >
          <span className="text-[13px] font-medium text-ink">
            {rows.length} 个文件已变更
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[12px] font-medium tabular-nums">
            <span className="text-ok">+{totals.added}</span>
            <span className="text-danger">-{totals.removed}</span>
          </span>
          {hasRealTurn && turnRecord && (
            <span className="shrink-0 font-mono text-[11px] text-subtle">
              第 {turnRecord.turnIndex + 1} 轮
            </span>
          )}
          <span className="text-muted">
            {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          </span>
        </button>

        <button
          type="button"
          onClick={() => openTurnReview()}
          title={
            hasRealTurn && turnRecord
              ? `在右侧工作台查看第 ${turnRecord.turnIndex + 1} 轮真实差异`
              : "在右侧工作台打开 Review 查看所有改动"
          }
          className="inline-flex shrink-0 items-center gap-1.5 rounded-[8px] border border-line bg-surface px-2.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover active:scale-[0.97]"
        >
          <IconFileDiff size={13} className="text-muted" />
          <span>Review</span>
        </button>
      </div>

      {expanded && (
        <div className="max-h-[260px] overflow-y-auto border-t border-line/70 py-1">
          {rows.map((row) => (
            <button
              key={row.key}
              type="button"
              onClick={() => openTurnReview(row.jumpPath)}
              title={`在 Review 中查看 ${row.jumpPath}`}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-hover"
            >
              <FileTypeBadge fileName={row.fileName} />
              <span className="shrink-0 text-[12.5px] font-medium text-ink">
                {row.fileName}
              </span>
              {row.status === "added" && (
                <span className="shrink-0 font-mono text-[10px] font-semibold text-ok">A</span>
              )}
              {row.status === "deleted" && (
                <span className="shrink-0 font-mono text-[10px] font-semibold text-danger">D</span>
              )}
              {row.status === "renamed" && (
                <span className="shrink-0 font-mono text-[10px] font-semibold text-warn">R</span>
              )}
              {row.dirPath && (
                <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
                  {row.dirPath}
                </span>
              )}
              {!row.dirPath && <span className="min-w-0 flex-1" />}
              {row.pending && (
                <span className="spinner !h-2.5 !w-2.5 shrink-0 !border-blue !border-t-transparent" />
              )}
              {row.isBinary ? (
                <span className="shrink-0 font-mono text-[11px] text-subtle">二进制</span>
              ) : (
                <span className="shrink-0 font-mono text-[12px] tabular-nums">
                  {row.added !== null && <span className="text-ok">+{row.added}</span>}
                  {row.added !== null && row.removed !== null && " "}
                  {row.removed !== null && <span className="text-danger">-{row.removed}</span>}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
