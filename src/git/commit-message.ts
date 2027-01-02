import template from "./commit-prompt.md?raw";
import type { CommitHarness, CommitLanguage } from "../settings";
import type { HarnessId } from "../harness";
import type { GitCommitContext, GitFileDiff, GitFileStatus, ModelInfo } from "../bridge/types";

export const COMMIT_PROMPT_TEMPLATE = template;

export interface CommitRuntimeAvailability {
  claudeAvailable: boolean;
  claudeUnavailableReason?: string | null;
  codexAvailable: boolean;
  codexUnavailableReason?: string | null;
  antigravityAvailable?: boolean;
  antigravityUnavailableReason?: string | null;
}

export interface ResolveCommitRuntimeResult {
  harness: HarnessId;
  unavailableReason: string | null;
}

/**
 * Pure commit-message runtime selector decoupled from activeTabId / AppState.
 * When `backgroundWorkflow` is true, Antigravity is rejected (AGENTS.md §4.7).
 */
export function resolveCommitRuntime(opts: {
  choice: CommitHarness;
  sourceHarness?: HarnessId;
  availability: CommitRuntimeAvailability;
  backgroundWorkflow?: boolean;
}): ResolveCommitRuntimeResult {
  const raw: HarnessId = opts.choice === "auto" ? (opts.sourceHarness ?? "claude") : opts.choice;
  if (opts.backgroundWorkflow && raw === "antigravity") {
    return {
      harness: "antigravity",
      unavailableReason: "Antigravity 不能用于后台工作流或自动生成提交说明",
    };
  }
  if (raw === "claude") {
    return {
      harness: "claude",
      unavailableReason: opts.availability.claudeAvailable
        ? null
        : (opts.availability.claudeUnavailableReason || "Claude Code 不可用"),
    };
  }
  if (raw === "codex") {
    return {
      harness: "codex",
      unavailableReason: opts.availability.codexAvailable
        ? null
        : (opts.availability.codexUnavailableReason || "Codex 不可用"),
    };
  }
  if (raw === "antigravity") {
    return {
      harness: "antigravity",
      unavailableReason: opts.availability.antigravityAvailable
        ? null
        : (opts.availability.antigravityUnavailableReason || "Antigravity 不可用"),
    };
  }
  return {
    harness: raw,
    unavailableReason: "请在设置中选择支持的提交信息运行环境",
  };
}

export const DEFAULT_MAX_TOTAL_DIFF_CHARS = 60_000;
export const DEFAULT_MIN_FILE_DIFF_SHARE = 600;
export const DEFAULT_MAX_DIFF_FILES = Math.floor(DEFAULT_MAX_TOTAL_DIFF_CHARS / DEFAULT_MIN_FILE_DIFF_SHARE);
export const DEFAULT_MAX_SUMMARY_LINES = 300;

const LONG_CHANGED_LINE_CHARS = 1000;
const OMIT_OVER_BUDGET = "over budget";

export const DEFAULT_EXCLUDE_GLOBS: readonly string[] = [
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/bun.lockb",
  "**/Cargo.lock",
  "**/go.sum",
  "**/poetry.lock",
  "**/uv.lock",
  "**/Pipfile.lock",
  "**/Gemfile.lock",
  "**/composer.lock",
  "**/gradle.lockfile",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.snap",
  "**/node_modules/**",
  "**/dist/**",
  "**/vendor/**",
  "**/generated/**",
  "**/__generated__/**",
  "**/*.pb.go",
  "**/*_pb2.py",
  "**/*.generated.*",
];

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
  omitReason?: string | null;
}

export interface BuildCommitPromptInput {
  repoName: string;
  repoPath?: string;
  branch: string;
  files: CommitFileContext[];
  context?: GitCommitContext;
  language?: CommitLanguage;
  customLanguage?: string;
  uiLanguage?: string;
  instructions?: string;
  excludeGlobs?: readonly string[];
  maxTotalDiffChars?: number;
  minFileDiffShare?: number;
}

export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 3;
      } else {
        out += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      out += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else {
      if (!/[A-Za-z0-9/_ -]/.test(ch)) out += "\\";
      out += ch;
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

const DEFAULT_EXCLUDE_REGEXES = DEFAULT_EXCLUDE_GLOBS.map(globToRegExp);

function compileExcludeRegexes(excludeGlobs?: readonly string[]): readonly RegExp[] {
  if (!excludeGlobs) return DEFAULT_EXCLUDE_REGEXES;
  return excludeGlobs.map((glob) => glob.trim()).filter(Boolean).map(globToRegExp);
}

function hasLongChangedLine(patch: string): boolean {
  for (const line of patch.split("\n")) {
    if (
      (line.startsWith("+") || line.startsWith("-")) &&
      !line.startsWith("+++") &&
      !line.startsWith("---") &&
      line.length - 1 > LONG_CHANGED_LINE_CHARS
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the omit reason for a file, or null when the diff body can be used.
 * First match wins: binary, deleted, excluded, minified or generated.
 */
export function classifyCommitFile(
  file: CommitFileContext,
  excludeRegexes: readonly RegExp[] = DEFAULT_EXCLUDE_REGEXES,
): string | null {
  if (file.isBinary) return "binary";
  if (file.status === "deleted") return "deleted";
  if (excludeRegexes.some((regex) => regex.test(file.path))) return "excluded";
  const patch = file.diffSnippet?.replace(/\r\n/g, "\n");
  if (patch && hasLongChangedLine(patch)) return "minified or generated";
  return null;
}

export function summaryOnly(
  file: CommitFileContext,
  excludeGlobs?: readonly string[],
): boolean {
  const regexes = compileExcludeRegexes(excludeGlobs);
  return file.isBinary === true || file.status === "deleted" || regexes.some((regex) => regex.test(file.path));
}

export function isTestOrDocPath(path: string): boolean {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const name = segments[segments.length - 1] ?? "";
  if (
    segments.some((segment) =>
      segment === "test" ||
      segment === "tests" ||
      segment === "spec" ||
      segment === "specs" ||
      segment === "__tests__" ||
      segment === "docs" ||
      segment === "doc" ||
      segment === "documentation",
    )
  ) {
    return true;
  }
  if (name.includes("test") || name.includes("spec")) return true;
  return name.endsWith(".md") || name.endsWith(".rst") || name.endsWith(".adoc") || name.endsWith(".txt");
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

export function formatUnifiedFilePatch(file: CommitFileContext, rawSnippet: string): string {
  const normalized = rawSnippet.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const body = file.isTruncated ? `${normalized}\n[... source diff truncated]` : normalized;
  if (body.startsWith("diff --git ")) return body;
  const oldPath = file.oldPath || file.path;
  const fromHeader = file.status === "added" || file.status === "untracked" ? "--- /dev/null" : `--- a/${oldPath}`;
  const toHeader = file.status === "deleted" ? "+++ /dev/null" : `+++ b/${file.path}`;
  return `diff --git a/${oldPath} b/${file.path}\n${fromHeader}\n${toHeader}\n${body}`;
}

function countChangedLines(lines: readonly string[]): number {
  let count = 0;
  for (const line of lines) {
    if (
      (line.startsWith("+") || line.startsWith("-")) &&
      !line.startsWith("+++") &&
      !line.startsWith("---")
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Cuts a unified patch to at most `share` characters on a line boundary, never inside the
 * file header. Returns null only when `share` cannot cover the header.
 */
export function cutPatch(patch: string, share: number): string | null {
  const normalized = patch.replace(/\r\n/g, "\n");
  if (share <= 0) return null;
  if (normalized.length <= share) return normalized;

  const lines = normalized.split("\n");
  let headerEnd = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("@@")) {
      headerEnd = i + 1;
      break;
    }
  }
  if (headerEnd < 0) {
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].startsWith("+++ ")) {
        headerEnd = i + 1;
        break;
      }
    }
  }
  if (headerEnd < 0) headerEnd = 1;

  let headerLen = 0;
  for (let i = 0; i < headerEnd; i += 1) {
    headerLen += lines[i].length + 1;
  }
  if (share < headerLen) return null;

  let used = 0;
  let keptCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const cost = lines[i].length + 1;
    if (i < headerEnd || used + cost <= share) {
      used += cost;
      keptCount = i + 1;
    } else {
      break;
    }
  }
  if (keptCount >= lines.length) return normalized;

  const omittedChanged = countChangedLines(lines.slice(keptCount));
  if (omittedChanged === 0) return normalized;
  const body = lines.slice(0, keptCount).join("\n");
  return `${body}\n[... ${omittedChanged} more changed lines omitted]`;
}

export interface AllocatedCommitFile {
  file: CommitFileContext;
  patch: string | null;
  omitReason: string | null;
}

/**
 * Water-filling allocation over files that still have a diff body, sorted shortest-first:
 * each file receives `min(len, floor(remaining / filesLeft))`. When the average share falls
 * below `minShare`, only the top `floor(budgetChars / minShare)` files keep a body,
 * prioritizing non-test/non-doc files first and larger changes first.
 */
export function allocateDiffBudget(
  entries: readonly AllocatedCommitFile[],
  budgetChars: number = DEFAULT_MAX_TOTAL_DIFF_CHARS,
  minShare: number = DEFAULT_MIN_FILE_DIFF_SHARE,
): AllocatedCommitFile[] {
  if (entries.length === 0) return [];
  const result = entries.map((entry) => ({ ...entry }));
  const candidates = result
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.patch !== null && entry.omitReason === null);
  if (candidates.length === 0) return result;

  const effectiveMinShare = Math.max(1, minShare);
  let chosen = candidates;
  if (budgetChars <= 0) {
    chosen = [];
  } else if (Math.floor(budgetChars / candidates.length) < effectiveMinShare) {
    const keepCount = Math.floor(budgetChars / effectiveMinShare);
    chosen = [...candidates]
      .sort((a, b) => {
        const docDiff = Number(isTestOrDocPath(a.entry.file.path)) - Number(isTestOrDocPath(b.entry.file.path));
        if (docDiff !== 0) return docDiff;
        const sizeA = (a.entry.file.additions ?? 0) + (a.entry.file.deletions ?? 0);
        const sizeB = (b.entry.file.additions ?? 0) + (b.entry.file.deletions ?? 0);
        return sizeB - sizeA;
      })
      .slice(0, keepCount);
  }

  const chosenIndices = new Set(chosen.map((item) => item.index));
  for (const item of candidates) {
    if (!chosenIndices.has(item.index)) {
      result[item.index] = {
        ...result[item.index],
        patch: null,
        omitReason: OMIT_OVER_BUDGET,
      };
    }
  }

  const sorted = [...chosen].sort((a, b) => (a.entry.patch?.length ?? 0) - (b.entry.patch?.length ?? 0));
  let remaining = Math.max(0, budgetChars);
  for (let pos = 0; pos < sorted.length; pos += 1) {
    const item = sorted[pos];
    const filesLeft = sorted.length - pos;
    const patch = result[item.index].patch;
    if (!patch) continue;
    const share = Math.min(patch.length, Math.floor(remaining / filesLeft));
    if (share >= patch.length) {
      remaining -= patch.length;
    } else {
      const cut = cutPatch(patch, share);
      if (cut === null) {
        result[item.index] = {
          ...result[item.index],
          patch: null,
          omitReason: OMIT_OVER_BUDGET,
        };
      } else {
        result[item.index] = {
          ...result[item.index],
          patch: cut,
        };
        remaining = Math.max(0, remaining - cut.length);
      }
    }
  }
  return result;
}

function summaryStatusCode(status: GitFileStatus): string {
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

export function formatSummaryLine(entry: AllocatedCommitFile): string {
  const { file, omitReason } = entry;
  const code = summaryStatusCode(file.status);
  const pathPart =
    (file.status === "renamed" || file.status === "copied") && file.oldPath
      ? `${file.oldPath} -> ${file.path}`
      : file.path;

  let counts = "";
  if (file.status !== "deleted") {
    if (file.status === "added" || file.status === "untracked") {
      if (file.additions !== null) counts = ` (+${file.additions})`;
    } else if (file.additions !== null || file.deletions !== null) {
      counts = ` (+${file.additions ?? 0} -${file.deletions ?? 0})`;
    }
  }

  const base = `${code}  ${pathPart}${counts}`;
  return omitReason ? `${base} [diff omitted: ${omitReason}]` : base;
}

export function renderChangeSummary(
  entries: readonly AllocatedCommitFile[],
  maxLines: number = DEFAULT_MAX_SUMMARY_LINES,
): string {
  const shown = entries.slice(0, maxLines);
  const lines = shown.map(formatSummaryLine);
  const remaining = entries.length - shown.length;
  if (remaining > 0) {
    lines.push(`... and ${remaining} more files`);
  }
  return lines.join("\n");
}

const MAX_SCOPES = 6;
const SCOPE_COVERAGE_THRESHOLD = 0.3;
const MAX_EXTRA_HISTORY_SCOPES = 2;
const HISTORY_SCOPE_RE = /^\w+\(([^)]+)\)!?:/;
const SOURCE_ROOT_RE = /(^|\/)src\/(main|test)\/[^/]+\//;

const CONTAINER_SEGMENTS = new Set([
  "src",
  "packages",
  "apps",
  "modules",
  "libs",
  "lib",
  "pkg",
  "services",
  "crates",
  "cmd",
  "internal",
  "plugins",
  "components",
]);

const NEVER_SUGGEST_SCOPES = new Set([
  "src",
  "main",
  "test",
  "tests",
  "java",
  "kotlin",
  "scala",
  "groovy",
  "resources",
  "lib",
  "app",
]);

function scopeCandidatesForPath(path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 1) return [];
  if (SOURCE_ROOT_RE.test(path)) {
    const parent = segments[segments.length - 2];
    return parent ? [parent.toLowerCase()] : [];
  }
  const first = segments[0];
  const candidate =
    CONTAINER_SEGMENTS.has(first.toLowerCase()) && segments.length > 2 ? segments[1] : first;
  return [candidate.toLowerCase()];
}

export function suggestScopes(
  changedPaths: readonly string[],
  recentSubjects: readonly string[] = [],
): string[] {
  if (changedPaths.length === 0) return [];

  const historyCounts = new Map<string, number>();
  for (const subject of recentSubjects) {
    const match = HISTORY_SCOPE_RE.exec(subject.trim());
    if (!match) continue;
    for (const rawScope of match[1].split(",")) {
      const name = rawScope.trim().toLowerCase();
      if (name) historyCounts.set(name, (historyCounts.get(name) ?? 0) + 1);
    }
  }

  const coverage = new Map<string, Set<number>>();
  changedPaths.forEach((path, index) => {
    for (const candidate of scopeCandidatesForPath(path)) {
      if (NEVER_SUGGEST_SCOPES.has(candidate)) continue;
      let covered = coverage.get(candidate);
      if (!covered) {
        covered = new Set<number>();
        coverage.set(candidate, covered);
      }
      covered.add(index);
    }
  });

  const result: string[] = [];
  const added = new Set<string>();
  const push = (name: string) => {
    if (added.has(name) || result.length >= MAX_SCOPES) return;
    added.add(name);
    result.push(name);
  };

  // 1. Path candidates that also occur in history, most files first.
  [...coverage.entries()]
    .filter(([name]) => historyCounts.has(name))
    .sort((a, b) => b[1].size - a[1].size)
    .forEach(([name]) => push(name));

  // 2. Other path candidates covering at least 30% of the files, most files first.
  const threshold = changedPaths.length * SCOPE_COVERAGE_THRESHOLD;
  [...coverage.entries()]
    .filter(([name, files]) => !historyCounts.has(name) && files.size >= threshold)
    .sort((a, b) => b[1].size - a[1].size)
    .forEach(([name]) => push(name));

  // 3. Up to 2 remaining history scopes by frequency.
  [...historyCounts.entries()]
    .filter(([name]) => !added.has(name))
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_EXTRA_HISTORY_SCOPES)
    .forEach(([name]) => push(name));

  return result.slice(0, MAX_SCOPES);
}

const TYPE_PREFIX_RE = /^[A-Za-z]+(?:\([^)]*\))?!?:[ \t]*/;
const HAN_RE = /[\u4E00-\u9FFF]/;
const KANA_RE = /[\u3040-\u30FF]/;

export function commitLanguage(input: BuildCommitPromptInput): string {
  if (input.language === "zh") return "Simplified Chinese";
  if (input.language === "en") return "English";
  if (input.language === "custom" && input.customLanguage?.trim()) {
    return input.customLanguage.trim();
  }
  const subjects = (input.context?.recentCommits ?? [])
    .map((msg) => msg.split(/\r?\n/)[0]?.trim() ?? "")
    .filter(Boolean);
  if (subjects.length === 0) {
    const ui = (input.uiLanguage ?? "").toLowerCase();
    if (ui.startsWith("zh")) return "Simplified Chinese";
    if (ui.startsWith("ja")) return "Japanese";
    return "English";
  }
  const stripped = subjects.map((subject) => subject.replace(TYPE_PREFIX_RE, ""));
  const hanSubjects = stripped.filter((subject) => HAN_RE.test(subject));
  if (hanSubjects.length * 2 >= stripped.length) {
    const kanaInHan = hanSubjects.filter((subject) => KANA_RE.test(subject)).length;
    return kanaInHan * 2 > hanSubjects.length ? "Japanese" : "Simplified Chinese";
  }
  const kanaCount = stripped.filter((subject) => KANA_RE.test(subject)).length;
  if (kanaCount * 2 >= stripped.length) return "Japanese";
  return "English";
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

export function buildCommitMessagePrompt(input: BuildCommitPromptInput): string {
  const maxTotal = input.maxTotalDiffChars ?? DEFAULT_MAX_TOTAL_DIFF_CHARS;
  const minShare = input.minFileDiffShare ?? DEFAULT_MIN_FILE_DIFF_SHARE;
  const excludeRegexes = compileExcludeRegexes(input.excludeGlobs);

  const classified: AllocatedCommitFile[] = input.files.map((file) => {
    const reason = file.omitReason ?? classifyCommitFile(file, excludeRegexes);
    if (reason) {
      return { file, patch: null, omitReason: reason };
    }
    const raw = file.diffSnippet?.replace(/\r\n/g, "\n").trim() ?? "";
    if (!raw) {
      return { file, patch: null, omitReason: null };
    }
    return {
      file,
      patch: formatUnifiedFilePatch(file, raw),
      omitReason: null,
    };
  });

  const allocated = allocateDiffBudget(classified, maxTotal, minShare);
  const recentCommits = input.context?.recentCommits ?? [];
  const recentSubjects = recentCommits.map((msg) => msg.split(/\r?\n/)[0] ?? "");
  const conventions = input.context?.conventions ?? [];
  const scopeCandidates = suggestScopes(
    allocated.map((entry) => entry.file.path),
    recentSubjects,
  );
  const changeSummary = renderChangeSummary(allocated);
  const diff = allocated
    .filter((entry) => entry.omitReason === null && entry.patch !== null)
    .map((entry) => entry.patch as string)
    .join("\n\n");

  const inputParts: string[] = [];

  if (input.instructions?.trim()) {
    inputParts.push(`<additional_instructions>\n${input.instructions.trim()}\n</additional_instructions>`);
  }

  if (conventions.length > 0) {
    const inner = conventions
      .map(([source, text]) => `<source name="${escapeXmlAttr(source)}">\n${text.trim()}\n</source>`)
      .join("\n");
    inputParts.push(`<repository_conventions>\n${inner}\n</repository_conventions>`);
  }

  if (recentCommits.length > 0) {
    const inner = recentCommits
      .map((message) => `<commit>\n${message.trim()}\n</commit>`)
      .join("\n");
    inputParts.push(`<recent_commits>\n${inner}\n</recent_commits>`);
  }

  if (scopeCandidates.length > 0) {
    inputParts.push(`<scope_candidates>${scopeCandidates.join(", ")}</scope_candidates>`);
  }

  if (input.branch.trim()) {
    inputParts.push(`<branch>${input.branch.trim()}</branch>`);
  }

  if (changeSummary.trim()) {
    inputParts.push(`<change_summary>\n${changeSummary.trim()}\n</change_summary>`);
  }

  if (diff.trim()) {
    inputParts.push(`<diff>\n${diff.trim()}\n</diff>`);
  }

  inputParts.push("Write the commit message for these changes.");

  const repoPath = input.repoPath?.trim() || input.repoName.trim() || ".";
  const header = template
    .trim()
    .replace("{{language}}", () => commitLanguage(input))
    .replace("{{repo_path}}", () => repoPath);

  return `${header}\n\n# Input\n\n${inputParts.join("\n\n")}`;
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
 * Picks the model and effort for the one-off commit-message session. When the user pinned a model
 * or effort in Experimental settings, honor that selection; otherwise default to the small tier at
 * low effort when supported.
 */
export function resolveCommitGenModel(
  models: readonly ModelInfo[],
  fallback: string | null = null,
  requestedModel: string | null = null,
  requestedEffort: string | null = null,
): CommitGenModelChoice {
  const pinnedModel = requestedModel?.trim() || null;
  const pinnedEffort = requestedEffort?.trim() || null;
  const entry = pinnedModel
    ? models.find((item) => item.value === pinnedModel)
    : models.find((item) => item.value === SMALL_TIER) ??
      models.find((item) => item.value === (fallback ?? "default")) ??
      models[0];
  const value = pinnedModel ?? entry?.value ?? "default";
  const supported = entry?.supportedEffortLevels ?? [];
  const effort = pinnedEffort
    ? supported.includes(pinnedEffort)
      ? pinnedEffort
      : null
    : supported.includes(COMMIT_GEN_EFFORT)
      ? COMMIT_GEN_EFFORT
      : null;
  return {
    model: value === "default" ? null : value,
    effort,
  };
}

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const OPEN_COMMIT_TAG = "<commit_message>";
const CLOSE_COMMIT_TAG = "</commit_message>";

const PREAMBLE_LINE_RE =
  /^(?:here(?:'s| is)\s+(?:a\s+|the\s+)?(?:suggested\s+|proposed\s+|generated\s+)?(?:git\s+)?commit\s+message|suggested\s+(?:git\s+)?commit\s+message|proposed\s+(?:git\s+)?commit\s+message|generated\s+(?:git\s+)?commit\s+message|(?:git\s+)?commit\s+message|以下是(?:建议的|生成的)?提交信息|建议(?:的)?提交信息|生成(?:的)?提交信息|提交信息)\s*[:：]\s*$/i;

const INLINE_PREFIX_RE =
  /^(?:(?:suggested|proposed|generated)\s+)?(?:git\s+)?commit\s+message\s*[:：]\s*|^(?:建议(?:的)?|生成(?:的)?)?提交信息\s*[:：]\s*/i;

function unwrapSingleFencedBlock(text: string): string {
  if (!text.startsWith("```")) return text;
  const firstLineEnd = text.indexOf("\n");
  if (firstLineEnd < 0) return text;
  const opening = text.slice(0, firstLineEnd).trimEnd();
  if (!/^```[A-Za-z0-9#+._-]*$/.test(opening)) return text;
  const body = text.slice(firstLineEnd + 1);
  const closeIndex = body.lastIndexOf("```");
  if (closeIndex < 0) return text;
  if (body.slice(closeIndex).trim() !== "```") return text;
  return body.slice(0, closeIndex).trim();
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
      continue;
    }
    if (open === close && open !== "`") {
      const count = inner.split(open).length - 1;
      if (count % 2 !== 0) continue;
    }
    return inner.trim();
  }
  return text;
}

export function normalizeGeneratedCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n");

  // 1. Strip <think> blocks, including an unterminated leading one.
  text = text.replace(THINK_BLOCK_RE, "");
  const thinkStart = text.indexOf("<think>");
  if (thinkStart >= 0 && text.indexOf("</think>", thinkStart) < 0 && text.slice(0, thinkStart).trim() === "") {
    text = text.slice(0, thinkStart);
  }

  // 2. Extract the last <commit_message>...</commit_message> block, discarding narration/tool output.
  const lastOpen = text.lastIndexOf(OPEN_COMMIT_TAG);
  if (lastOpen >= 0) {
    const afterOpen = lastOpen + OPEN_COMMIT_TAG.length;
    const closeAfter = text.indexOf(CLOSE_COMMIT_TAG, afterOpen);
    text = closeAfter >= 0 ? text.slice(afterOpen, closeAfter) : text.slice(afterOpen);
  }

  text = text.trim();
  if (!text) return "";

  // 3. Unwrap preamble + fenced code block, or standalone fenced block.
  const preambleAndFence = text.match(/^([^\n]+)\n+```[^\n]*\n([\s\S]*?)\n```(?:\s*)$/);
  if (preambleAndFence && PREAMBLE_LINE_RE.test(preambleAndFence[1].trim())) {
    text = preambleAndFence[2].trim();
  } else {
    text = unwrapSingleFencedBlock(text);
  }

  // 4. Strip standalone preamble line(s) or a generic preface ending with ':' / '：' + blank line.
  let lines = text.split("\n");
  while (lines.length > 0 && PREAMBLE_LINE_RE.test(lines[0].trim())) {
    lines.shift();
    while (lines.length > 0 && lines[0].trim() === "") {
      lines.shift();
    }
  }
  if (
    lines.length >= 3 &&
    lines[1].trim() === "" &&
    (lines[0].trimEnd().endsWith(":") || lines[0].trimEnd().endsWith("："))
  ) {
    lines = lines.slice(2);
  }
  text = lines.join("\n").trim();

  // 5. Re-check fenced block, inline prefixes, and outer quotes.
  text = unwrapSingleFencedBlock(text);
  text = text.replace(INLINE_PREFIX_RE, "").trim();
  text = unwrapOuterQuotes(text);

  text = text
    .replace(/^```[^\n]*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();

  // 6. Trim trailing horizontal whitespace per line and collapse excess blank lines.
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}
