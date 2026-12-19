import type { ReactNode } from "react";
import type { GitFileStatus } from "../bridge/types";
import { msg } from "../locale";

const TEST_DIR_SEGMENTS = new Set([
  "test",
  "tests",
  "__tests__",
  "spec",
  "specs",
  "androidtest",
  "testfixtures",
]);

/**
 * Determine whether a file path belongs to a test scope (matching IntelliJ IDEA's Tests file color):
 * - Any ancestor directory is a standard test directory (`src/test/...`, `tests/...`, `__tests__/...`, `spec/...`)
 *   including test resources such as `src/test/resources/a.json`
 * - Or the file name follows a standard test naming convention (`*.test.*`, `*.spec.*`, `*Test.java`, etc.)
 */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  if (!normalized) return false;

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;

  for (let i = 0; i < segments.length - 1; i += 1) {
    if (TEST_DIR_SEGMENTS.has(segments[i].toLowerCase())) {
      return true;
    }
  }

  const baseName = segments[segments.length - 1];
  if (/\.(?:test|spec)\.[^.]+$/i.test(baseName)) return true;
  if (/(?:Test|Tests|Spec|[a-z0-9_]IT)\.(?:java|kt|kts|scala|groovy)$/.test(baseName)) return true;
  if (/_test\.(?:go|rs|py)$/i.test(baseName)) return true;
  if (/^test_.*\.py$/i.test(baseName)) return true;
  if (/(?:Test|Tests)\.(?:cs|swift|m|mm)$/.test(baseName)) return true;

  return false;
}

/** Return the IntelliJ IDEA-inspired text color class for a file name given its Git status. */
export function gitStatusFileNameClass(status: GitFileStatus): string {
  switch (status) {
    case "modified":
      return "git-file-modified";
    case "added":
      return "git-file-added";
    case "untracked":
      return "git-file-untracked";
    case "deleted":
      return "git-file-deleted";
    case "renamed":
    case "copied":
      return "git-file-renamed";
    case "conflicted":
      return "git-file-conflicted";
    default:
      return "text-ink-strong";
  }
}

export function gitStatusLabel(status: GitFileStatus): string {
  switch (status) {
    case "modified":
      return msg("已修改");
    case "added":
      return msg("新增");
    case "untracked":
      return msg("未跟踪");
    case "deleted":
      return msg("已删除");
    case "renamed":
      return msg("已重命名");
    case "copied":
      return msg("已复制");
    case "conflicted":
      return msg("冲突");
    default:
      return status;
  }
}

export function LineCounts({
  additions,
  deletions,
  className = "",
}: {
  additions: number | null;
  deletions: number | null;
  className?: string;
}) {
  const showAdd = additions !== null && additions > 0;
  const showDel = deletions !== null && deletions > 0;
  if (!showAdd && !showDel) return null;

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 font-mono text-code-sm tabular-nums ${className}`}
    >
      {showAdd && <span className="text-ok">+{additions}</span>}
      {showDel && <span className="text-danger">−{deletions}</span>}
    </span>
  );
}

export function LineBar({
  additions,
  deletions,
  className = "",
}: {
  additions: number | null;
  deletions: number | null;
  className?: string;
}) {
  const add = Math.max(0, additions ?? 0);
  const del = Math.max(0, deletions ?? 0);
  const total = add + del;
  if (total === 0) return null;

  let addSquares = 0;
  if (add === 0) {
    addSquares = 0;
  } else if (del === 0) {
    addSquares = 5;
  } else {
    addSquares = Math.max(1, Math.min(4, Math.round((add / total) * 5)));
  }
  const delSquares = 5 - addSquares;

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center gap-[1.5px] ${className}`}
    >
      {Array.from({ length: addSquares }, (_, idx) => (
        <span key={`a-${idx}`} className="h-[9px] w-[3.5px] rounded-[1.5px] bg-ok" />
      ))}
      {Array.from({ length: delSquares }, (_, idx) => (
        <span key={`d-${idx}`} className="h-[9px] w-[3.5px] rounded-[1.5px] bg-danger" />
      ))}
    </span>
  );
}

export function KbdChip({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <kbd
      className={`inline-flex items-center justify-center rounded-[5px] border border-line-default bg-surface px-1.5 py-px font-mono text-[10.5px] leading-tight text-muted select-none ${className}`}
    >
      {children}
    </kbd>
  );
}
