import template from "./commit-prompt.md?raw";
import type { CommitLanguage } from "../settings";
import type { GitCommitContext, GitFileDiff, GitFileStatus, ModelInfo } from "../bridge/types";

export const DEFAULT_MAX_TOTAL_DIFF_CHARS = 60_000;
export const DEFAULT_MAX_FILE_DIFF_CHARS = 16_000;
export const DEFAULT_MAX_DIFF_FILES = 20;

export interface CommitFileContext {
  path: string;
  oldPath?: string | null;
  status: GitFileStatus;
  hasStaged: boolean;
  hasUnstaged: boolean;
  additions: number | null;
  deletions: number | null;
  diffSnippet?: string;
  isBinary?: boolean;
  isTruncated?: boolean;
}

export interface BuildCommitPromptInput {
  repoName: string;
  branch: string;
  files: CommitFileContext[];
  context?: GitCommitContext;
  language?: CommitLanguage;
  customLanguage?: string;
  uiLanguage?: string;
  instructions?: string;
  maxTotalDiffChars?: number;
  maxFileDiffChars?: number;
}

function statusTag(status: GitFileStatus): string {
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

export function formatGitFileDiffSnippet(diff: GitFileDiff): string {
  if (diff.isBinary) return "";
  const raw = diff.rawSnippet.replace(/\r\n/g, "\n").trim();
  if (diff.hunks.length === 0) return raw;

  const lines: string[] = [];
  for (const hunk of diff.hunks) {
    if (hunk.header) lines.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      lines.push(`${prefix}${line.text}`);
    }
  }
  return lines.join("\n").trim();
}

export function truncateDiffSnippet(
  snippet: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const normalized = snippet.replace(/\r\n/g, "\n").trim();
  if (!normalized || maxChars <= 0) {
    return { text: "", truncated: normalized.length > 0 };
  }
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }

  const suffix = "\n... (truncated)";
  const budget = Math.max(0, maxChars - suffix.length);
  if (budget === 0) {
    return { text: normalized.slice(0, maxChars), truncated: true };
  }

  const slice = normalized.slice(0, budget);
  const lastNewline = slice.lastIndexOf("\n");
  const cut = lastNewline >= Math.floor(budget * 0.6) ? slice.slice(0, lastNewline) : slice;
  return {
    text: `${cut.trimEnd()}${suffix}`,
    truncated: true,
  };
}

function formatFileSummaryLine(file: CommitFileContext): string {
  const pathLabel = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path;
  const statParts: string[] = [];
  if (file.additions !== null && file.additions > 0) statParts.push(`+${file.additions}`);
  if (file.deletions !== null && file.deletions > 0) statParts.push(`-${file.deletions}`);
  const stats = statParts.length > 0 ? ` (${statParts.join(" ")})` : "";
  const binaryTag = file.isBinary ? " [binary]" : "";
  const stageTag =
    file.hasStaged && file.hasUnstaged
      ? " [staged+unstaged]"
      : file.hasStaged
        ? " [staged]"
        : "";
  const summaryTag = !file.diffSnippet && !file.isBinary ? " [summary only]" : "";
  return `- [${statusTag(file.status)}] ${pathLabel}${stats}${stageTag}${binaryTag}${summaryTag}`;
}

export function summaryOnly(file: CommitFileContext): boolean {
  return file.isBinary === true || file.status === "deleted" ||
    /(?:^|\/)(?:node_modules|dist|vendor|generated|__generated__)\//i.test(file.path) ||
    /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum|.*\.lockb?|.*\.lockfile|.*lock\.json)$/i.test(file.path) ||
    /(?:\.min\.(?:js|css)|\.map|\.snap|\.pb\.go|_pb2\.py|\.generated\.[^/]+)$/i.test(file.path);
}

export function commitLanguage(input: BuildCommitPromptInput): string {
  if (input.language === "zh") return "Simplified Chinese";
  if (input.language === "en") return "English";
  if (input.language === "custom" && input.customLanguage?.trim()) return input.customLanguage.trim();
  const subjects = (input.context?.recentCommits ?? []).map((msg) =>
    msg.split("\n")[0].replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, "").trim()
  ).filter(Boolean);
  if (!subjects.length) return input.uiLanguage || "zh-CN";
  const japanese = subjects.filter((s) => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s)).length;
  if (japanese * 2 >= subjects.length) return "Japanese";
  return subjects.filter((s) => /\p{Script=Han}/u.test(s)).length * 2 >= subjects.length
    ? "Simplified Chinese" : "English";
}

export function buildCommitMessagePrompt(input: BuildCommitPromptInput): string {
  const maxTotal = input.maxTotalDiffChars ?? DEFAULT_MAX_TOTAL_DIFF_CHARS;
  const maxPerFile = input.maxFileDiffChars ?? DEFAULT_MAX_FILE_DIFF_CHARS;

  const summaryLines = input.files.map(formatFileSummaryLine);

  const diffBlocks: string[] = [];
  let remaining = maxTotal;
  let omittedDiffCount = 0;

  for (const file of input.files) {
    if (summaryOnly(file)) continue;
    const raw = file.diffSnippet?.replace(/\r\n/g, "\n").trim() ?? "";
    if (!raw) continue;

    const header = `### ${file.path}\n`;
    const minNeeded = header.length + 48;
    if (remaining < minNeeded) {
      omittedDiffCount += 1;
      continue;
    }

    const allowance = Math.min(maxPerFile, remaining - header.length);
    const source = file.isTruncated ? raw + "\n... (source diff truncated)" : raw;
    const { text } = truncateDiffSnippet(source, allowance);
    if (!text) continue;

    const block = header + text;
    diffBlocks.push(block);
    remaining = Math.max(0, remaining - block.length - 2);
  }

  const history = input.context?.recentCommits ?? [];
  const scopes = new Set<string>();
  for (const message of history) {
    const scope = /^[a-z]+\(([\w./-]+)\)!?:/i.exec(message)?.[1];
    if (scope) scopes.add(scope);
  }
  for (const file of input.files) {
    const dirs = file.path.split("/").slice(0, -1);
    const area = dirs.find((part) => !["src", "lib", "packages", "apps", "tests"].includes(part));
    if (area) scopes.add(area);
  }
  const sections: string[] = [
    template.trim().replace("{{language}}", () => commitLanguage(input)),
    "",
    "Supplemental instructions: " + JSON.stringify(input.instructions?.trim() || ""),
    "Repository conventions: " + JSON.stringify(input.context?.conventions ?? []),
    "Recent commits: " + JSON.stringify(history),
    "Scope candidates: " + JSON.stringify([...scopes].slice(0, 20)),
    "",
    `Repository: ${input.repoName}`,
    `Branch: ${input.branch}`,
    `Selected files (${input.files.length}):`,
    ...summaryLines,
  ];

  if (diffBlocks.length > 0) {
    sections.push("", "Diff excerpts:", diffBlocks.join("\n\n"));
  }
  if (omittedDiffCount > 0) {
    sections.push(
      "",
      `(${omittedDiffCount} additional file diff${omittedDiffCount > 1 ? "s" : ""} omitted due to length limit; see full file list above.)`,
    );
  }

  return sections.join("\n");
}

export interface CommitGenModelChoice {
  /** CLI `--model` value; null asks for the catalog default. */
  model: string | null;
  /** Effort for the one-off session; null when the model has no effort levels. */
  effort: string | null;
}

const SMALL_TIER = "sonnet";
const COMMIT_GEN_EFFORT = "low";

/**
 * Picks the model and effort for the one-off commit-message session. A commit message is a short
 * mechanical summary, so it runs on the small tier whenever the catalog has one, whatever the tab
 * is using, at the lowest effort that tier supports.
 */
export function resolveCommitGenModel(
  models: readonly ModelInfo[],
  fallback: string | null = null,
): CommitGenModelChoice {
  const entry =
    models.find((item) => item.value === SMALL_TIER) ??
    models.find((item) => item.value === (fallback ?? "default")) ??
    models[0];
  const value = entry?.value ?? "default";
  const supported = entry?.supportedEffortLevels ?? [];
  return {
    model: value === "default" ? null : value,
    effort: supported.includes(COMMIT_GEN_EFFORT) ? COMMIT_GEN_EFFORT : null,
  };
}

const PREAMBLE_LINE_RE =
  /^(?:here(?:'s| is)\s+(?:a\s+|the\s+)?(?:suggested\s+|proposed\s+|generated\s+)?(?:git\s+)?commit\s+message|suggested\s+(?:git\s+)?commit\s+message|proposed\s+(?:git\s+)?commit\s+message|generated\s+(?:git\s+)?commit\s+message|(?:git\s+)?commit\s+message|以下是(?:建议的|生成的)?提交信息|建议(?:的)?提交信息|生成(?:的)?提交信息|提交信息)\s*[:：]\s*$/i;

const INLINE_PREFIX_RE =
  /^(?:(?:suggested|proposed|generated)\s+)?(?:git\s+)?commit\s+message\s*[:：]\s*|^(?:建议(?:的)?|生成(?:的)?)?提交信息\s*[:：]\s*/i;

function unwrapSingleFencedBlock(text: string): string {
  const fullFence = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  if (fullFence) {
    return fullFence[1].trim();
  }
  const singleLineFence = text.match(/^```[^\n]*\n([\s\S]*?)```$/);
  if (singleLineFence) {
    return singleLineFence[1].trim();
  }
  return text;
}

function unwrapOuterQuotes(text: string): string {
  if (text.length < 2) return text;
  const pairs: readonly [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["「", "」"],
    ["`", "`"],
  ];
  for (const [open, close] of pairs) {
    if (!text.startsWith(open) || !text.endsWith(close)) continue;
    const inner = text.slice(open.length, text.length - close.length);
    if (open === "`" && inner.includes("`")) {
      // Avoid breaking messages like "`foo` and `bar`"
      continue;
    }
    if (open === close && open !== "`") {
      // Only unwrap if inner does not have an unescaped matching quote before the end that suggests two separate quoted segments.
      const count = inner.split(open).length - 1;
      if (count % 2 !== 0) continue;
    }
    return inner.trim();
  }
  return text;
}

export function normalizeGeneratedCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  // If there is a preamble line followed by a fenced code block, extract the fenced block.
  const preambleAndFence = text.match(/^([^\n]+)\n+```[^\n]*\n([\s\S]*?)\n```(?:\s*)$/);
  if (preambleAndFence && PREAMBLE_LINE_RE.test(preambleAndFence[1].trim())) {
    text = preambleAndFence[2].trim();
  } else {
    text = unwrapSingleFencedBlock(text);
  }

  // Strip standalone preamble line(s) at the top.
  const lines = text.split("\n");
  while (lines.length > 0 && PREAMBLE_LINE_RE.test(lines[0].trim())) {
    lines.shift();
    while (lines.length > 0 && lines[0].trim() === "") {
      lines.shift();
    }
  }
  text = lines.join("\n").trim();

  // Re-check for a fenced block now exposed after removing preamble.
  text = unwrapSingleFencedBlock(text);

  // Strip inline prefix on the first line (e.g. "Commit message: feat: ...").
  text = text.replace(INLINE_PREFIX_RE, "").trim();

  // Unwrap accidental outer quotes / single backticks.
  text = unwrapOuterQuotes(text);

  // Strip stray leading/trailing fence markers if malformed.
  text = text
    .replace(/^```[^\n]*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();

  // Trim trailing horizontal whitespace on each line and collapse excess blank lines.
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}
