import { useMemo, useState } from "react";
import type { TabState } from "../app-store";
import { diffCounts, type DiffLine } from "../chat/tool-summary";
import { editLines, toolFileEdits } from "../chat/tool-edits";
import type { Item, ToolStatus } from "../chat/types";
import { displayPath } from "../format";
import { msg } from "../locale";
import { IconChevronRight, IconFileDiff, IconX } from "./Icons";
import { LineCounts } from "./ReviewVisuals";
import { SimpleDiffPre } from "./SimpleDiffPre";

const EDIT_TOOL_NAMES = new Set(["Edit", "Write", "MultiEdit"]);
const DIFF_PREVIEW_LINES = 80;

export interface FileEditOperation {
  id: string;
  toolName: "Edit" | "Write" | "MultiEdit";
  status: ToolStatus;
  lines: DiffLine[];
  added: number;
  removed: number;
}

export interface ChangedFileSummary {
  filePath: string;
  relPath: string;
  fileName: string;
  dirPath: string;
  added: number;
  removed: number;
  pending: boolean;
  operations: FileEditOperation[];
}

export function extractChangedFiles(items: readonly Item[], cwd: string): ChangedFileSummary[] {
  const byPath = new Map<string, ChangedFileSummary>();
  const chainByPath = new Map<string, { firstBefore: string; lastAfter: string } | null>();

  for (const item of items) {
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) {
      if (block.kind !== "tool" || !EDIT_TOOL_NAMES.has(block.name) ||
          block.status !== "done" || block.result?.isError) continue;
      for (const { path, lines, beforeText, afterText } of toolFileEdits(block)) {
        const filePath = path.startsWith("/") || !cwd ? path : `${cwd.replace(/\/$/, "")}/${path.replace(/^\.\//, "")}`;
        const counts = diffCounts(lines);
        const op: FileEditOperation = {
          id: block.id,
          toolName: block.name as FileEditOperation["toolName"],
          status: block.status,
          lines,
          ...counts,
        };

        const existing = byPath.get(filePath);
        if (existing) {
          const chain = chainByPath.get(filePath);
          if (chain && beforeText !== undefined && afterText !== undefined && beforeText === chain.lastAfter) {
            chain.lastAfter = afterText;
            const net = diffCounts(editLines(chain.firstBefore, afterText));
            existing.added = net.added;
            existing.removed = net.removed;
          } else {
            chainByPath.set(filePath, null);
            existing.added += counts.added;
            existing.removed += counts.removed;
          }
          existing.operations.push(op);
          continue;
        }
        chainByPath.set(
          filePath,
          beforeText !== undefined && afterText !== undefined
            ? { firstBefore: beforeText, lastAfter: afterText }
            : null,
        );
        const relPath = displayPath(filePath, cwd) || filePath;
        const slash = relPath.lastIndexOf("/");
        byPath.set(filePath, {
          filePath,
          relPath,
          fileName: relPath.slice(slash + 1),
          dirPath: slash > 0 ? relPath.slice(0, slash) : "",
          ...counts,
          pending: false,
          operations: [op],
        });
      }
    }
  }

  return [...byPath.values()];
}

function OperationDiff({ op, index, total }: { op: FileEditOperation; index: number; total: number }) {
  const [showAll, setShowAll] = useState(false);
  const truncated = !showAll && op.lines.length > DIFF_PREVIEW_LINES;
  const visible = truncated ? op.lines.slice(0, DIFF_PREVIEW_LINES) : op.lines;
  const isPending = op.status === "running" || op.status === "streaming";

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
          {isPending ? msg("正在生成改动内容…") : msg("（无行级差异）")}
        </div>
      ) : (
        <SimpleDiffPre
          lines={visible}
          tintPlainText
          className="max-h-72 rounded-[8px] bg-code-block leading-[1.55] shadow-[inset_0_0_0_1px_var(--line)]"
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

export function ChangesDrawer({ tab, onClose }: { tab: TabState; onClose: () => void }) {
  const files = useMemo(
    () => extractChangedFiles(tab.chat.items, tab.cwd),
    [tab.chat.items, tab.cwd],
  );

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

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

  const allExpanded = files.length > 0 && files.every((file, index) => isExpanded(file.filePath, index));

  const toggleAll = () => {
    const next = !allExpanded;
    const map: Record<string, boolean> = {};
    for (const file of files) map[file.filePath] = next;
    setExpanded(map);
  };

  return (
    <aside
      aria-label={msg("文件改动")}
      className="flex h-full w-[380px] shrink-0 flex-col border-l border-line bg-canvas"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-ui font-semibold text-ink-strong">{msg("文件改动")}</span>
          {files.length > 0 && (
            <LineCounts additions={totals.added} deletions={totals.removed} className="shrink-0" />
          )}
        </div>
        <div className="flex items-center gap-1">
          {files.length > 1 && (
            <button
              type="button"
              onClick={toggleAll}
              className="rounded-md px-2 py-1 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {allExpanded ? msg("全部折叠") : msg("全部展开")}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title={msg("关闭")}
            aria-label={msg("关闭文件改动面板")}
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={15} />
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-2">
        {files.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <IconFileDiff size={20} className="text-subtle" />
            <p className="text-ui text-muted">{msg("本会话暂无文件改动")}</p>
            <p className="text-ui-sm text-subtle">
              {msg("Edit、Write、MultiEdit 修改过的文件会汇总显示在这里")}
            </p>
          </div>
        ) : (
          files.map((file, index) => {
            const open = isExpanded(file.filePath, index);
            return (
              <div
                key={file.filePath}
                className={open ? "helm-card my-1.5 shrink-0 overflow-hidden" : "shrink-0"}
              >
                <button
                  type="button"
                  onClick={() => toggleFile(file.filePath, index)}
                  title={file.filePath}
                  aria-expanded={open}
                  className="flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-hover"
                >
                  <IconChevronRight
                    size={12}
                    className={`shrink-0 text-subtle transition-transform duration-150 ${open ? "rotate-90" : ""}`}
                  />
                  <span className="max-w-[60%] shrink-0 truncate text-ui font-medium text-ink-strong">
                    {file.fileName}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ui-sm text-subtle">
                    {file.dirPath}
                  </span>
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

                {open && (
                  <div className="flex min-w-0 flex-col gap-2 border-t border-line p-2">
                    {file.operations.map((op, opIdx) => (
                      <OperationDiff
                        key={`${op.id}-${opIdx}`}
                        op={op}
                        index={opIdx}
                        total={file.operations.length}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
