import { useMemo, useState } from "react";
import type { TabState } from "../app-store";
import { diffCounts, lineDiff, type DiffLine } from "../chat/tool-summary";
import type { Block, Item, ToolStatus } from "../chat/types";
import { displayPath } from "../format";
import { IconChevronDown, IconChevronRight, IconFileDiff, IconX } from "./Icons";

type ToolBlock = Extract<Block, { kind: "tool" }>;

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

function getToolFilePath(input: Record<string, unknown>): string {
  if (typeof input.file_path === "string" && input.file_path.trim()) return input.file_path.trim();
  if (typeof input.path === "string" && input.path.trim()) return input.path.trim();
  return "";
}

function extractDiffLines(tool: ToolBlock): DiffLine[] {
  const input = tool.input;
  if (tool.name === "Edit") {
    const oldText = typeof input.old_string === "string" ? input.old_string : "";
    const newText = typeof input.new_string === "string" ? input.new_string : "";
    if (!oldText && !newText) return [];
    return lineDiff(oldText, newText);
  }
  if (tool.name === "Write") {
    const content = typeof input.content === "string" ? input.content : "";
    if (!content) return [];
    return content.split("\n").map((text): DiffLine => ({ kind: "add", text }));
  }
  if (tool.name === "MultiEdit") {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    const combined: DiffLine[] = [];
    for (const entry of edits) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const oldText = typeof record.old_string === "string" ? record.old_string : "";
      const newText = typeof record.new_string === "string" ? record.new_string : "";
      if (!oldText && !newText) continue;
      combined.push(...lineDiff(oldText, newText));
    }
    return combined;
  }
  return [];
}

export function extractChangedFiles(items: Item[], cwd: string): ChangedFileSummary[] {
  const byPath = new Map<string, ChangedFileSummary>();

  for (const item of items) {
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) {
      if (block.kind !== "tool" || !EDIT_TOOL_NAMES.has(block.name)) continue;
      if (block.status === "denied" || block.status === "error" || block.status === "interrupted") {
        continue;
      }
      const filePath = getToolFilePath(block.input);
      if (!filePath) continue;

      const lines = extractDiffLines(block);
      const counts = diffCounts(lines);
      const op: FileEditOperation = {
        id: block.id,
        toolName: block.name as "Edit" | "Write" | "MultiEdit",
        status: block.status,
        lines,
        added: counts.added,
        removed: counts.removed,
      };
      const isPending = block.status === "running" || block.status === "streaming";

      const existing = byPath.get(filePath);
      if (existing) {
        existing.added += counts.added;
        existing.removed += counts.removed;
        existing.pending = existing.pending || isPending;
        existing.operations.push(op);
      } else {
        const relPath = displayPath(filePath, cwd) || filePath;
        const slash = relPath.lastIndexOf("/");
        const fileName = slash >= 0 ? relPath.slice(slash + 1) : relPath;
        const dirPath = slash > 0 ? relPath.slice(0, slash) : "";
        byPath.set(filePath, {
          filePath,
          relPath,
          fileName,
          dirPath,
          added: counts.added,
          removed: counts.removed,
          pending: isPending,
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
        <pre className="max-h-72 overflow-auto rounded-[8px] border border-line/70 bg-canvas p-2 font-mono text-[11.5px] leading-[1.55]">
          {visible.map((line, lineIdx) => (
            <div
              key={lineIdx}
              className={`whitespace-pre px-1 ${
                line.kind === "add"
                  ? "bg-ok/10 text-ok"
                  : "bg-danger/10 text-danger"
              }`}
            >
              {line.kind === "add" ? "+ " : "− "}
              {line.text}
            </div>
          ))}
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
      aria-label="文件改动"
      className="flex h-full w-[380px] shrink-0 flex-col border-l border-line bg-canvas"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line/70 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[13.5px] font-medium text-ink">文件改动</span>
          {files.length > 0 && (
            <span className="shrink-0 font-mono text-[11.5px] text-muted">
              <span className="text-ok">+{totals.added}</span>{" "}
              <span className="text-danger">−{totals.removed}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {files.length > 1 && (
            <button
              type="button"
              onClick={toggleAll}
              className="rounded-md px-2 py-1 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {allExpanded ? "全部折叠" : "全部展开"}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="关闭"
            aria-label="关闭文件改动面板"
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={15} />
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3.5 py-3.5">
        {files.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <IconFileDiff size={20} className="text-subtle" />
            <p className="text-[13px] text-muted">本会话暂无文件改动</p>
            <p className="text-[11.5px] text-subtle">
              Edit、Write、MultiEdit 修改过的文件会汇总显示在这里
            </p>
          </div>
        ) : (
          files.map((file, index) => {
            const open = isExpanded(file.filePath, index);
            return (
              <div
                key={file.filePath}
                className="rounded-[10px] border border-line bg-surface/50"
              >
                <button
                  type="button"
                  onClick={() => toggleFile(file.filePath, index)}
                  title={file.filePath}
                  className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-hover"
                >
                  <span className="shrink-0 text-muted">
                    {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-[12.5px] font-medium text-ink">
                        {file.fileName}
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
                    {file.dirPath && (
                      <div className="truncate font-mono text-[10.5px] text-subtle">
                        {file.dirPath}
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11.5px]">
                    <span className="text-ok">+{file.added}</span>{" "}
                    <span className="text-danger">−{file.removed}</span>
                  </span>
                </button>

                {open && (
                  <div className="mx-2 mb-2 flex flex-col gap-2 rounded-[8px] border border-line/80 bg-surface-2 p-2">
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
