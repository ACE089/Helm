import { useMemo, useState } from "react";
import { useApp } from "../app-store";
import { msg } from "../locale";
import type { ChangedFileSummary } from "./ChangesDrawer";
import { FileTypeBadge } from "./FileTypeBadge";
import { IconChevronRight, IconFileDiff } from "./Icons";
import { isTestFilePath, LineCounts } from "./ReviewVisuals";

export interface ChatChangesCardProps {
  files: ChangedFileSummary[];
  tabId: string;
  editGroupId: string;
  turnKey?: string;
  turnIndex?: number | null;
}

export function ChatChangesCard({ files, tabId, editGroupId, turnKey, turnIndex }: ChatChangesCardProps) {
  const [expanded, setExpanded] = useState(false);
  const { openReviewInWorkbench } = useApp.getState();

  const totals = useMemo(
    () =>
      files.reduce(
        (acc, row) => ({
          added: acc.added + row.added,
          removed: acc.removed + row.removed,
        }),
        { added: 0, removed: 0 },
      ),
    [files],
  );

  if (files.length === 0) return null;

  const openTurnReview = (filePath?: string) => {
    openReviewInWorkbench(
      turnKey
        ? {
            tabId,
            filePath,
            turnKey,
            source: "turn",
            scopeHint: "turn",
          }
        : {
            tabId,
            filePath,
            editGroupId,
            source: "turn",
            scopeHint: "turn",
          },
    );
  };

  return (
    <div className="helm-card mt-3 overflow-hidden">
      <div className="flex items-center justify-between gap-2 py-1.5 pl-3 pr-1.5">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-ink"
        >
          <IconChevronRight
            size={12}
            className={`shrink-0 text-subtle transition-transform duration-150 ${expanded ? "rotate-90" : ""}`}
          />
          <span className="text-ui font-medium text-ink-strong">
            {msg("{count} 个文件已变更", { count: files.length })}
          </span>
          {(totals.added > 0 || totals.removed > 0) && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-code-sm tabular-nums">
              {totals.added > 0 && <span className="text-ok">+{totals.added}</span>}
              {totals.removed > 0 && <span className="text-danger">-{totals.removed}</span>}
            </span>
          )}
          {turnIndex != null && (
            <span className="shrink-0 text-ui-xs text-subtle">
              {msg("第 {turn} 轮", { turn: turnIndex + 1 })}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => openTurnReview()}
          title={msg("在右侧 Review 中查看本轮编辑")}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line-default bg-surface-2 px-2.5 text-ui-sm font-medium text-ink-strong transition-colors hover:bg-hover active:scale-[0.97]"
        >
          <IconFileDiff size={13} className="text-muted" />
          <span>{msg("Review")}</span>
        </button>
      </div>

      {expanded && (
        <div className="max-h-[260px] overflow-y-auto border-t border-line p-1">
          {files.map((file) => {
            const path = file.relPath || file.filePath;
            const isTestFile = isTestFilePath(path);
            return (
              <button
                key={file.filePath}
                type="button"
                data-test-file={isTestFile ? "true" : undefined}
                onClick={() => openTurnReview(path)}
                title={msg("在 Review 中查看 {path}", { path })}
                className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left transition-colors ${isTestFile ? "review-row-test" : "hover:bg-hover"}`}
              >
                <FileTypeBadge fileName={path || file.fileName} />
                <span className="max-w-[60%] shrink-0 truncate text-ui font-medium text-ink-strong">
                  {file.fileName}
                </span>
                <span className="min-w-0 flex-1 truncate text-ui-sm text-subtle">
                  {file.dirPath}
                </span>
                <LineCounts additions={file.added} deletions={file.removed} className="shrink-0" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
