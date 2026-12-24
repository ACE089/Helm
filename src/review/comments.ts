import { useApp } from "../app-store";
import { msg } from "../locale";

export type DiffCommentLine = { side: "old" | "new"; line: number; text: string };
export interface DiffCommentSource {
  cwd: string;
  repoRelPath: string;
  filePath: string;
  oldPath?: string | null;
  tabId?: string;
  snapshot?: boolean;
  staged?: boolean;
}

export function formatDiffComment(source: DiffCommentSource, line: DiffCommentLine, comment: string): string {
  const file = line.side === "old" ? source.oldPath || source.filePath : source.filePath;
  const path = [source.repoRelPath === "." ? "" : source.repoRelPath, file].filter(Boolean).join("/");
  const version = line.side === "old" ? msg("旧版") : msg("新版");
  const comparison = source.snapshot ? msg("历史快照") : source.staged ? msg("已暂存 Diff") : msg("未暂存 Diff");
  // Code may itself contain Markdown fences. Preserve the exact selected line.
  let fenceLength = 3;
  for (const match of line.text.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
  const fence = "`".repeat(fenceLength);
  return `${msg("Diff 批注")} · ${JSON.stringify(path)}:${line.line} (${version} · ${comparison})\n${fence}\n${line.text}\n${fence}\n${comment.trim()}`;
}

export function addDiffCommentToDraft(source: DiffCommentSource, line: DiffCommentLine, comment: string): boolean {
  const state = useApp.getState();
  const tab = source.tabId ? state.tabs[source.tabId] : undefined;
  if (!tab || tab.cwd !== source.cwd || !comment.trim() || !Number.isSafeInteger(line.line) || line.line < 1) return false;
  state.insertQuoteIntoDraft(formatDiffComment(source, line, comment), tab.id);
  state.showToast(msg("批注已加入会话草稿"), "info");
  return true;
}
