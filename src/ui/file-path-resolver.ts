import type { Bridge, WorkspaceFileContent, WorkspaceFileEntry } from "../bridge/types";
import type { Item } from "../chat/types";

export const EXTERNAL_FILE_PREFIX = "external:";
export const JAR_FILE_PREFIX = "jar:";
export const JDK_FILE_PREFIX = "jdk:/";

export function isExternalFilePath(path: string): boolean {
  return path.startsWith("external:/") || path.startsWith("external:~/");
}

export function stripExternalFilePrefix(path: string): string {
  return isExternalFilePath(path) ? path.slice(EXTERNAL_FILE_PREFIX.length) : path;
}

export function toExternalFilePath(absPath: string): string {
  const normalized = absPath.replaceAll("\\", "/").trim();
  return isExternalFilePath(normalized) ? normalized : `${EXTERNAL_FILE_PREFIX}${normalized}`;
}

export function isJarFilePath(path: string): boolean {
  return path.startsWith(JAR_FILE_PREFIX) && path.includes("!");
}

export function isJdkFilePath(path: string): boolean {
  return path.startsWith(JDK_FILE_PREFIX);
}

export function isVirtualDependencyPath(path: string): boolean {
  return isJarFilePath(path) || isJdkFilePath(path);
}

export function parseJarFilePath(
  path: string,
): { jarPath: string; jarName: string; entryPath: string } | null {
  if (!path.startsWith(JAR_FILE_PREFIX)) return null;
  const body = path.slice(JAR_FILE_PREFIX.length);
  const bangIdx = body.lastIndexOf("!");
  if (bangIdx <= 0) return null;

  const jarPath = body.slice(0, bangIdx).replaceAll("\\", "/").trim();
  const rawEntry = body.slice(bangIdx + 1).replaceAll("\\", "/").trim();
  let start = 0;
  while (start < rawEntry.length && rawEntry.charCodeAt(start) === 47) {
    start += 1;
  }
  const entryPath = start > 0 ? rawEntry.slice(start) : rawEntry;
  if (!jarPath || !entryPath) return null;

  const lastSlash = jarPath.lastIndexOf("/");
  const jarName = lastSlash >= 0 ? jarPath.slice(lastSlash + 1) : jarPath;
  if (!jarName) return null;

  return { jarPath, jarName, entryPath };
}

export function displayVirtualFilePath(path: string): string {
  if (isJarFilePath(path)) {
    const parsed = parseJarFilePath(path);
    if (parsed) return parsed.entryPath;
  }
  if (isJdkFilePath(path)) {
    return path.slice(JDK_FILE_PREFIX.length);
  }
  if (isExternalFilePath(path)) {
    return stripExternalFilePrefix(path);
  }
  return path;
}

export interface ParsedFileRef {
  rawPath: string;
  line?: number;
  endLine?: number;
}

export interface ResolvedFileTarget {
  relPath: string;
  line?: number;
  endLine?: number;
  preloaded?: WorkspaceFileContent;
  blockedReason?: string;
}

export interface FileCandidate {
  relPath: string;
  fileName: string;
  dirPath: string;
  /** True when the file was touched or explicitly referenced in the current session. */
  inSession: boolean;
  /** Number of trailing path segments matching the query (>= 1). */
  suffixScore: number;
  /** True when the input path matched this exact workspace-relative path directly. */
  exactMatch: boolean;
  /** Optional already-fetched file content to avoid a duplicate read on open. */
  preloaded?: WorkspaceFileContent;
}

export interface ResolvedFileCandidates {
  rawPath: string;
  line?: number;
  endLine?: number;
  candidates: FileCandidate[];
  blockedReason?: string;
}

export interface ResolveCandidatesOptions {
  overrideLine?: number;
  overrideEndLine?: number;
  /** Workspace-relative or absolute paths touched/referenced in the current session, ordered by priority. */
  sessionPaths?: readonly string[];
}

const KNOWN_FILE_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "java", "kt", "kts", "scala", "groovy", "gradle",
  "rs", "go", "py", "pyi", "rb", "php", "swift", "dart", "lua", "zig", "ex", "exs",
  "c", "cc", "cpp", "cxx", "h", "hh", "hpp", "hxx", "cs", "m", "mm",
  "html", "htm", "xhtml", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "xml", "plist", "iml",
  "properties", "ini", "conf", "cfg", "env", "lock",
  "md", "mdx", "markdown", "txt", "rst", "adoc", "csv", "tsv",
  "sql", "graphql", "gql", "proto", "prisma", "tf", "tfvars", "hcl",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "dockerfile", "cmake", "mk", "diff", "patch",
  "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp",
  "jsp", "ftl", "vm", "ejs", "hbs", "jinja", "j2", "tpl", "tmpl",
]);

/** Extensions safe to recognize even on bare filenames (without a `/` separator) in inline code. */
const BARE_FILENAME_EXTENSIONS = new Set(
  [...KNOWN_FILE_EXTENSIONS].filter((ext) => ext.length >= 2 && ext !== "env"),
);

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "dockerfile",
  "makefile",
  "gnumakefile",
  "cmakelists.txt",
  "gemfile",
  "rakefile",
  "podfile",
  "jenkinsfile",
  "vagrantfile",
  "procfile",
  "license",
  "readme",
  "changelog",
  "cargo.toml",
  "cargo.lock",
  "package.json",
  "tsconfig.json",
  ".gitignore",
  ".gitattributes",
  ".dockerignore",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".prettierrc",
  ".eslintrc",
  ".env",
]);

const EXTERNAL_SCHEME_RE = /^(?:https?|mailto|tel|data|javascript|blob|ws|wss|ftp|ssh|git|vscode|idea|cursor|conversation):/i;

function decodeSafe(input: string): string {
  if (!input.includes("%")) return input;
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function normalizeSlashes(input: string): string {
  return input.replaceAll("\\", "/");
}

function stripWrappingPunctuation(raw: string): string {
  let s = raw.trim();
  // Strip matching quotes or angle brackets
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("`") && s.endsWith("`")) ||
    (s.startsWith("<") && s.endsWith(">"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parsePositiveInt(str: string | undefined): number | undefined {
  if (!str) return undefined;
  const n = Number.parseInt(str, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Extract path + optional line/endLine from a string that may contain:
 * - `file:///abs/path.java#L12-L20`
 * - `src/App.tsx:42`, `src/App.tsx:42:10`, `src/App.tsx:42-50`
 * - `src/App.tsx#L42`, `src/App.tsx#L42-L50`, `src/App.tsx#42`
 * - `src/App.tsx (line 42)`, `src/App.tsx (lines 42-50)`
 */
export function parseFileReference(
  input: string,
  opts?: { allowBareFilename?: boolean; fromLinkHref?: boolean },
): ParsedFileRef | null {
  const allowBare = opts?.allowBareFilename ?? false;
  const fromLinkHref = opts?.fromLinkHref ?? false;

  let text = stripWrappingPunctuation(input);
  if (!text || text.length > 512) return null;
  if (text.includes("\n") || text.includes("\r")) return null;

  // Reject web/external schemes (but allow file:// and helm-file://)
  let hadFileScheme = false;
  if (/^helm-file:\/\//i.test(text)) {
    hadFileScheme = true;
    text = decodeSafe(text.replace(/^helm-file:\/\//i, ""));
  } else if (/^file:\/\//i.test(text)) {
    hadFileScheme = true;
    text = decodeSafe(text.replace(/^file:\/\/(?:localhost)?/i, ""));
    // Strip Windows drive leading slash `/C:/...`
    if (/^\/[a-zA-Z]:\//.test(text)) text = text.slice(1);
  } else if (EXTERNAL_SCHEME_RE.test(text)) {
    return null;
  } else if (fromLinkHref && text.startsWith("#")) {
    return null;
  } else if (fromLinkHref) {
    text = decodeSafe(text);
  }

  let line: number | undefined;
  let endLine: number | undefined;

  // 1. Trailing ` (line 42)` / ` (lines 42-50)` / ` (L42)` / ` (第42行)`
  const parenLineMatch = text.match(
    /\s*[（(](?:lines?\s*|L|第\s*)(\d+)(?:\s*[-–~到至]\s*L?(\d+))?\s*行?[）)]$/i,
  );
  if (parenLineMatch) {
    line = parsePositiveInt(parenLineMatch[1]);
    endLine = parsePositiveInt(parenLineMatch[2]);
    text = text.slice(0, parenLineMatch.index).trim();
  }

  // 2. Hash fragment `#L12-L34`, `#L12C5`, `#12-34`, `#12`
  if (line === undefined) {
    const hashMatch = text.match(/#L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i);
    if (hashMatch) {
      line = parsePositiveInt(hashMatch[1]);
      endLine = parsePositiveInt(hashMatch[2]);
      text = text.slice(0, hashMatch.index);
    }
  }

  // 3. Colon suffix `:12`, `:12:5`, `:12-34`, `:12:5-34:10`
  if (line === undefined) {
    const colonMatch = text.match(/:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/);
    if (colonMatch) {
      // Avoid stripping Windows drive letters like `C:`
      const prefix = text.slice(0, colonMatch.index);
      if (prefix.length > 1) {
        line = parsePositiveInt(colonMatch[1]);
        endLine = parsePositiveInt(colonMatch[2]);
        text = prefix;
      }
    }
  }

  // Strip query strings on link hrefs (e.g. `?foo=bar`)
  if (fromLinkHref && text.includes("?")) {
    text = text.slice(0, text.indexOf("?"));
  }

  const normalized = normalizeSlashes(text).trim();
  if (!normalized || normalized === "/" || normalized === "." || normalized === "..") {
    return null;
  }
  // Reject directory-only trailing slash
  if (normalized.endsWith("/")) return null;
  // Reject shell commands / sentences with multiple spaces unless from file:// or link href
  if (!hadFileScheme && !fromLinkHref && /\s{2,}/.test(normalized)) return null;
  if (!hadFileScheme && !fromLinkHref && /\s/.test(normalized)) {
    // Allow spaces only in clear absolute/relative paths with a known extension
    if (!normalized.includes("/")) return null;
  }

  // Reject glob patterns or regexes
  if (/[*?[\]{}|<>]/.test(normalized)) return null;

  // Reject pure version strings (`v1.2.3`, `1.5.26`), IP addresses (`127.0.0.1`), dates (`2026/12/08`)
  if (/^v?\d+(?:\.\d+)+$/i.test(normalized)) return null;
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(normalized)) return null;
  if (/^\d+(?:\/\d+)+$/.test(normalized)) return null;

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const fileName = segments[segments.length - 1];
  const lowerName = fileName.toLowerCase();

  // Reject filenames that look like domain names without path (e.g., `example.com`)
  const dotIdx = lowerName.lastIndexOf(".");
  const ext = dotIdx > 0 && dotIdx < lowerName.length - 1 ? lowerName.slice(dotIdx + 1) : "";
  const isKnownExact =
    KNOWN_EXTENSIONLESS_FILES.has(lowerName) ||
    lowerName.startsWith("dockerfile.") ||
    lowerName.startsWith(".env.");

  const hasSlash = normalized.includes("/");
  const isExplicitRelative =
    normalized.startsWith("./") || normalized.startsWith("../") || normalized.startsWith("~/");
  const isAbsolute = normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized);

  if (hadFileScheme || fromLinkHref) {
    // Explicit link href: accept any local-looking path (not just slash-less plain words unless known file)
    if (hasSlash || isKnownExact || (ext && BARE_FILENAME_EXTENSIONS.has(ext))) {
      return { rawPath: normalized, line, endLine };
    }
    return null;
  }

  if (hasSlash) {
    // Reject obvious non-paths like `A/B`, `Yes/No`, `GET/POST`, `改动/Review`
    const hasKnownExt = ext !== "" && KNOWN_FILE_EXTENSIONS.has(ext);
    const hasReasonableCustomExt =
      ext !== "" &&
      /^[a-z][a-z0-9]{1,7}$/.test(ext) &&
      (isAbsolute || isExplicitRelative || segments.length >= 2);
    if (hasKnownExt || isKnownExact || (hasReasonableCustomExt && !/^[A-Z0-9_]+$/.test(fileName))) {
      // Avoid matching `foo/bar` with no extension unless it's a known extensionless file
      // or an absolute path with >= 3 segments
      return { rawPath: normalized, line, endLine };
    }
    if (isAbsolute && segments.length >= 3 && !/\s/.test(normalized) && !/[^\x20-\x7E]/.test(fileName)) {
      return { rawPath: normalized, line, endLine };
    }
    return null;
  }

  // No slash -> bare filename (e.g. `SampleCollector.java` or `FilesPane.tsx:42`)
  if (!allowBare) return null;
  if (isKnownExact) {
    return { rawPath: normalized, line, endLine };
  }
  if (ext && BARE_FILENAME_EXTENSIONS.has(ext)) {
    // Avoid dotted code expressions like `this.state.ts` or `a.b.go` (more than 2 dots unless `.d.ts` / `.test.ts` / `.spec.tsx` / `.config.js` / `.module.css`)
    const dotCount = (fileName.match(/\./g) ?? []).length;
    if (dotCount === 1) {
      // Reject names starting with lowercase single char like `a.go` unless explicit line number
      if (dotIdx === 1 && line === undefined) return null;
      return { rawPath: normalized, line, endLine };
    }
    if (
      dotCount === 2 &&
      /\.(?:test|spec|d|min|config|module|stories|styles|types|prod|dev|local|bak)\.[a-z0-9]+$/i.test(
        fileName,
      )
    ) {
      return { rawPath: normalized, line, endLine };
    }
  }

  return null;
}

export type TextPathSegment =
  | { kind: "text"; text: string }
  | { kind: "file"; text: string; ref: ParsedFileRef };

// Matches path-like tokens in plain prose (must contain at least one `/` to avoid false positives on words).
const PLAIN_TEXT_PATH_RE =
  /(?:file:\/\/[^\s"'`<>()[\]{}，。；：、！？]+|(?:(?:~|\.\.?)?\/[\p{L}\p{M}\p{N}_.@-]+(?:\/[\p{L}\p{M}\p{N}_.@-]+)*|[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+)(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L?\d+(?:-L?\d+)?)?)/gu;

/**
 * Split a plain text string into text and unambiguous file-path segments.
 * Only matches paths with `/` (or `file://`) and skips web URLs (`http://`, `https://`, etc.).
 */
export function splitPlainTextFileRefs(text: string): TextPathSegment[] {
  if (!text || (!text.includes("/") && !text.includes("\\"))) {
    return [{ kind: "text", text }];
  }

  const segments: TextPathSegment[] = [];
  let lastIndex = 0;

  PLAIN_TEXT_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_TEXT_PATH_RE.exec(text)) !== null) {
    const start = match.index;
    let raw = match[0];

    // Skip if preceded by `/` (e.g. second slash of `https://...`) or alphanumeric/colon inside a URL token
    if (start > 0 && /[A-Za-z0-9_:/]/.test(text[start - 1])) {
      continue;
    }
    const tokenStart = (() => {
      let i = start;
      while (i > 0 && !/[\s"'`<>()[\]{}，。；：、！？]/.test(text[i - 1])) i -= 1;
      return i;
    })();
    const tokenPrefix = text.slice(tokenStart, start);
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(tokenPrefix) && !/^file:\/\//i.test(tokenPrefix)) {
      continue;
    }

    // Trim trailing sentence punctuation (`.,;:)` etc.)
    while (raw.length > 0 && /[.,;:!?)]$/.test(raw)) {
      raw = raw.slice(0, -1);
    }
    if (!raw) continue;

    const parsed = parseFileReference(raw, { allowBareFilename: false });
    if (!parsed) continue;

    if (start > lastIndex) {
      segments.push({ kind: "text", text: text.slice(lastIndex, start) });
    }
    segments.push({ kind: "file", text: raw, ref: parsed });
    lastIndex = start + raw.length;
  }

  if (segments.length === 0) {
    return [{ kind: "text", text }];
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return segments;
}

function cleanRelCandidate(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of normalizeSlashes(raw).split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

function splitRelPath(relPath: string): { fileName: string; dirPath: string } {
  const slash = relPath.lastIndexOf("/");
  return {
    fileName: slash >= 0 ? relPath.slice(slash + 1) : relPath,
    dirPath: slash > 0 ? relPath.slice(0, slash) : "",
  };
}

function splitDirectCandidates(rawPath: string, cwd: string): {
  exactInWorkspace: string[];
  fallbackRel: string[];
} {
  const cleanCwd = normalizeSlashes(cwd).replace(/\/+$/, "");
  const cwdBaseName = cleanCwd.split("/").filter(Boolean).pop() ?? "";
  const exactInWorkspace: string[] = [];
  const fallbackRel: string[] = [];
  const pushUnique = (list: string[], candidate: string | null) => {
    if (candidate && !list.includes(candidate)) {
      list.push(candidate);
    }
  };

  if (rawPath.startsWith("/")) {
    const cwdVariants = cleanCwd ? [cleanCwd] : [];
    if (cleanCwd.startsWith("/private/")) {
      cwdVariants.push(cleanCwd.slice("/private".length));
    } else if (cleanCwd.startsWith("/var/") || cleanCwd.startsWith("/tmp/")) {
      cwdVariants.push(`/private${cleanCwd}`);
    }
    for (const variant of cwdVariants) {
      if (rawPath.startsWith(`${variant}/`)) {
        pushUnique(exactInWorkspace, cleanRelCandidate(rawPath.slice(variant.length + 1)));
      }
    }
    if (cwdBaseName) {
      const marker = `/${cwdBaseName}/`;
      const idx = rawPath.lastIndexOf(marker);
      if (idx >= 0) {
        const candidate = cleanRelCandidate(rawPath.slice(idx + marker.length));
        if (candidate && !exactInWorkspace.includes(candidate)) {
          pushUnique(fallbackRel, candidate);
        }
      }
    }
  } else if (!rawPath.startsWith("~/") && !isExternalFilePath(rawPath)) {
    const cleaned = cleanRelCandidate(rawPath);
    pushUnique(exactInWorkspace, cleaned);
    if (cleaned && cwdBaseName && cleaned.startsWith(`${cwdBaseName}/`)) {
      const stripped = cleanRelCandidate(cleaned.slice(cwdBaseName.length + 1));
      if (stripped && !exactInWorkspace.includes(stripped)) {
        pushUnique(fallbackRel, stripped);
      }
    }
  }

  return { exactInWorkspace, fallbackRel };
}

// Attachments identify an exact file. A renamed or deleted attachment must
// never fall through to a similarly named workspace file.
export function attachmentFilePath(path: string, cwd: string): string | null {
  const raw = normalizeSlashes(path);
  if (isVirtualDependencyPath(raw)) return raw;
  return splitDirectCandidates(raw, cwd).exactInWorkspace[0] ??
    (isExplicitExternalInput(raw) ? toExternalFilePath(raw) : null);
}

function buildDirectCandidates(rawPath: string, cwd: string): string[] {
  const { exactInWorkspace, fallbackRel } = splitDirectCandidates(rawPath, cwd);
  return [...exactInWorkspace, ...fallbackRel];
}

function isExplicitExternalInput(rawPath: string): boolean {
  return isExternalFilePath(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("~/");
}

function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return "";
}

function externalPreviewError(err: unknown, rawPath: string): string | undefined {
  const unavailable = err && typeof err === "object" && "code" in err &&
    err.code === "external_preview_unavailable";
  if (unavailable || isExternalFilePath(rawPath) || rawPath.startsWith("~/")) {
    return extractErrorMessage(err).trim() || undefined;
  }
}

function normalizePathToWorkspaceRel(rawPath: string, cwd: string): string | null {
  const normalized = normalizeSlashes(rawPath).trim();
  if (!normalized) return null;
  const candidates = buildDirectCandidates(normalized, cwd);
  return candidates[0] ?? null;
}

function buildSessionRankMap(
  sessionPaths: readonly string[] | undefined,
  cwd: string,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!sessionPaths || sessionPaths.length === 0) return map;
  let rank = 0;
  for (const raw of sessionPaths) {
    const rel = normalizePathToWorkspaceRel(raw, cwd);
    if (!rel) continue;
    const key = rel.toLowerCase();
    if (!map.has(key)) {
      map.set(key, rank);
      rank += 1;
    }
  }
  return map;
}

/**
 * Extract normalized workspace-relative file paths touched or referenced in the current session,
 * ordered from highest relevance (most recent tool calls / attachments / turn files) to lowest.
 */
export function extractSessionFilePaths(
  items: readonly Item[],
  cwd: string,
  extraPaths?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushPath = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = parseFileReference(trimmed, { allowBareFilename: false, fromLinkHref: true });
    const target = parsed?.rawPath ?? trimmed;
    const rel = normalizePathToWorkspaceRel(target, cwd);
    if (!rel) return;
    const key = rel.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(rel);
    }
  };

  // Pass 1: recent tool calls & user attachments/mentions (newest first)
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "assistant") {
      for (let b = item.blocks.length - 1; b >= 0; b -= 1) {
        const block = item.blocks[b];
        if (block.kind !== "tool") continue;
        const input = block.input;
        pushPath(input.file_path);
        pushPath(input.path);
        pushPath(input.target_file);
        pushPath(input.notebook_path);
        if (Array.isArray(input.files)) {
          for (const entry of input.files) pushPath(entry);
        }
        if (Array.isArray(input.paths)) {
          for (const entry of input.paths) pushPath(entry);
        }
      }
    } else if (item.kind === "user") {
      if (item.attachments) {
        for (const att of item.attachments) pushPath(att.path);
      }
      if (item.segments) {
        for (const seg of item.segments) {
          if (seg.type === "mention") pushPath(seg.path);
        }
      }
    }
  }

  // Pass 2: explicit extra paths (e.g. TurnRecord.files workspaceRelPath)
  if (extraPaths) {
    for (const p of extraPaths) pushPath(p);
  }

  // Pass 3: explicit multi-segment paths mentioned in assistant/user text (newest first)
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "assistant") {
      for (let b = item.blocks.length - 1; b >= 0; b -= 1) {
        const block = item.blocks[b];
        if (block.kind !== "text") continue;
        for (const seg of splitPlainTextFileRefs(block.text)) {
          if (seg.kind === "file") pushPath(seg.ref.rawPath);
        }
      }
    } else if (item.kind === "user" && item.text) {
      for (const seg of splitPlainTextFileRefs(item.text)) {
        if (seg.kind === "file") pushPath(seg.ref.rawPath);
      }
    }
  }

  return ordered;
}

function suffixMatchScore(candidatePath: string, querySegments: string[]): number {
  const candSegs = candidatePath.toLowerCase().split("/");
  const qLen = querySegments.length;
  const cLen = candSegs.length;
  let matched = 0;
  while (
    matched < qLen &&
    matched < cLen &&
    candSegs[cLen - 1 - matched] === querySegments[qLen - 1 - matched]
  ) {
    matched += 1;
  }
  return matched;
}

/**
 * Rank all matching files from workspace search results.
 * Prioritizes files touched/referenced in the current session, then closest path suffix match,
 * then shallower directory depth.
 */
export function rankWorkspaceMatches(
  rawPath: string,
  entries: readonly WorkspaceFileEntry[],
  opts?: { cwd?: string; sessionPaths?: readonly string[] },
): FileCandidate[] {
  const files = entries.filter((e) => !e.isDir);
  if (files.length === 0) return [];

  const normalized = normalizeSlashes(rawPath).replace(/^\/+/, "");
  const querySegs = normalized
    .split("/")
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => s.toLowerCase());
  if (querySegs.length === 0) return [];

  const targetName = querySegs[querySegs.length - 1];
  const sessionRank = buildSessionRankMap(opts?.sessionPaths, opts?.cwd ?? "");

  const deduped = new Map<string, { entry: WorkspaceFileEntry; relPath: string; score: number }>();
  for (const entry of files) {
    const relPath = cleanRelCandidate(entry.path);
    if (!relPath) continue;
    const { fileName } = splitRelPath(relPath);
    if (fileName.toLowerCase() !== targetName && entry.name.toLowerCase() !== targetName) {
      continue;
    }
    const score = suffixMatchScore(relPath, querySegs);
    if (score < 1) continue;
    const key = relPath.toLowerCase();
    if (!deduped.has(key)) {
      deduped.set(key, { entry, relPath, score });
    }
  }

  if (deduped.size === 0) return [];

  let items = [...deduped.values()];

  // When the user specified parent directory segments and at least one file matches >= 2 segments,
  // narrow candidates to the best matching directory suffix tier so unrelated same-name files are excluded.
  if (querySegs.length > 1) {
    let maxScore = 0;
    for (const item of items) {
      if (item.score > maxScore) maxScore = item.score;
    }
    if (maxScore >= 2) {
      items = items.filter((item) => item.score === maxScore);
    }
  }

  const ranked = items.map(({ relPath, score }): FileCandidate => {
    const { fileName, dirPath } = splitRelPath(relPath);
    return {
      relPath,
      fileName,
      dirPath,
      inSession: sessionRank.has(relPath.toLowerCase()),
      suffixScore: score,
      exactMatch: false,
    };
  });

  ranked.sort((a, b) => {
    if (a.inSession !== b.inSession) return a.inSession ? -1 : 1;
    if (a.inSession && b.inSession) {
      const ra = sessionRank.get(a.relPath.toLowerCase()) ?? Number.POSITIVE_INFINITY;
      const rb = sessionRank.get(b.relPath.toLowerCase()) ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
    }
    if (a.suffixScore !== b.suffixScore) return b.suffixScore - a.suffixScore;
    const depthA = a.relPath.split("/").length;
    const depthB = b.relPath.split("/").length;
    if (depthA !== depthB) return depthA - depthB;
    if (a.relPath.length !== b.relPath.length) return a.relPath.length - b.relPath.length;
    return a.relPath.localeCompare(b.relPath);
  });

  return ranked;
}

/**
 * Pick the best matching file from workspace search results by longest path suffix match.
 */
export function pickBestWorkspaceMatch(
  rawPath: string,
  entries: readonly WorkspaceFileEntry[],
): string | null {
  const ranked = rankWorkspaceMatches(rawPath, entries);
  return ranked.length > 0 ? ranked[0].relPath : null;
}

/**
 * Resolve a model-emitted file reference to all ranked candidate files in the workspace.
 * - Explicit relative/absolute paths that exist directly return a single exact candidate.
 * - Bare filenames (e.g. `types.ts`, `package.json`) and unmatched partial paths search the
 *   workspace and return all ranked candidates so the UI can open immediately on a single match
 *   or present an inline disambiguation picker when multiple files share the name.
 */
export async function resolveWorkspaceFileCandidates(
  api: Pick<Bridge, "readWorkspaceFile" | "searchWorkspaceFiles">,
  cwd: string,
  rawInput: string,
  opts?: ResolveCandidatesOptions,
): Promise<ResolvedFileCandidates> {
  const parsed = parseFileReference(rawInput, { allowBareFilename: true, fromLinkHref: true });
  const rawPath = parsed?.rawPath ?? normalizeSlashes(rawInput).trim();
  const line = opts?.overrideLine ?? parsed?.line;
  const endLine = opts?.overrideEndLine ?? parsed?.endLine;

  if (!cwd || !rawPath) {
    return { rawPath, line, endLine, candidates: [] };
  }

  const isBareFilename = !rawPath.includes("/");
  const { exactInWorkspace, fallbackRel } = splitDirectCandidates(rawPath, cwd);
  const sessionRank = buildSessionRankMap(opts?.sessionPaths, cwd);

  // 1. Try exact paths inside the workspace first.
  if (!isBareFilename) {
    for (const candidate of exactInWorkspace) {
      try {
        const content = await api.readWorkspaceFile(cwd, candidate);
        const relPath = cleanRelCandidate(content.path || candidate) ?? candidate;
        const { fileName, dirPath } = splitRelPath(relPath);
        const querySegs = rawPath.split("/").filter((s) => s && s !== "." && s !== "..");
        return {
          rawPath,
          line,
          endLine,
          candidates: [
            {
              relPath,
              fileName,
              dirPath,
              inSession: sessionRank.has(relPath.toLowerCase()),
              suffixScore: Math.max(1, querySegs.length),
              exactMatch: true,
              preloaded: content,
            },
          ],
        };
      } catch {
        // Not at this exact relative path — keep trying
      }
    }

    // 2. For explicit absolute / `~/` paths outside the workspace (e.g. `/tmp/shot.png`),
    // try controlled read-only external preview before falling back to fuzzy workspace matches.
    if (exactInWorkspace.length === 0 && isExplicitExternalInput(rawPath)) {
      try {
        const extReq = toExternalFilePath(rawPath);
        const content = await api.readWorkspaceFile(cwd, extReq);
        const resolvedPath = content.path || extReq;
        const { fileName, dirPath } = splitRelPath(stripExternalFilePrefix(resolvedPath));
        return {
          rawPath,
          line,
          endLine,
          candidates: [
            {
              relPath: resolvedPath,
              fileName,
              dirPath: dirPath ? `/${dirPath.replace(/^\/+/, "")}` : "/",
              inSession: false,
              suffixScore: 1,
              exactMatch: true,
              preloaded: content,
            },
          ],
        };
      } catch (err) {
        const blocked = externalPreviewError(err, rawPath);
        if (blocked) {
          return { rawPath, line, endLine, candidates: [], blockedReason: blocked };
        }
        // Not found externally (e.g. container/virtual absolute path) — fall through to workspace fallback.
      }
    }

    for (const candidate of fallbackRel) {
      try {
        const content = await api.readWorkspaceFile(cwd, candidate);
        const relPath = cleanRelCandidate(content.path || candidate) ?? candidate;
        const { fileName, dirPath } = splitRelPath(relPath);
        const querySegs = rawPath.split("/").filter((s) => s && s !== "." && s !== "..");
        return {
          rawPath,
          line,
          endLine,
          candidates: [
            {
              relPath,
              fileName,
              dirPath,
              inSession: sessionRank.has(relPath.toLowerCase()),
              suffixScore: Math.max(1, querySegs.length),
              exactMatch: true,
              preloaded: content,
            },
          ],
        };
      } catch {
        // Not at this fallback relative path
      }
    }
  }

  // Search workspace by filename so bare filenames and partial sub-repo paths surface all duplicates.
  const fileName = rawPath.split("/").filter(Boolean).pop();
  if (fileName) {
    try {
      const results = await api.searchWorkspaceFiles(cwd, fileName, true);
      const ranked = rankWorkspaceMatches(rawPath, results, {
        cwd,
        sessionPaths: opts?.sessionPaths,
      });
      if (ranked.length > 0) {
        return { rawPath, line, endLine, candidates: ranked };
      }
    } catch {
      // Search failed — fall through to direct probe fallback for bare filenames
    }
  }

  // Fallback for bare filenames that exist at workspace root even if search omitted them.
  if (isBareFilename) {
    for (const candidate of [...exactInWorkspace, ...fallbackRel]) {
      try {
        const content = await api.readWorkspaceFile(cwd, candidate);
        const relPath = cleanRelCandidate(content.path || candidate) ?? candidate;
        const { fileName: name, dirPath } = splitRelPath(relPath);
        return {
          rawPath,
          line,
          endLine,
          candidates: [
            {
              relPath,
              fileName: name,
              dirPath,
              inSession: sessionRank.has(relPath.toLowerCase()),
              suffixScore: 1,
              exactMatch: true,
            },
          ],
        };
      } catch {
        // Not found at root
      }
    }
  }

  return { rawPath, line, endLine, candidates: [] };
}

/**
 * Resolve any model-emitted file reference (relative, absolute, workspace-prefixed,
 * sub-repo partial path, or bare filename) against the workspace root `cwd`.
 */
export async function resolveWorkspaceFileRef(
  api: Pick<Bridge, "readWorkspaceFile" | "searchWorkspaceFiles">,
  cwd: string,
  rawInput: string,
  overrideLine?: number,
  overrideEndLine?: number,
): Promise<ResolvedFileTarget | null> {
  if (!cwd) return null;

  const parsed = parseFileReference(rawInput, { allowBareFilename: true, fromLinkHref: true });
  const rawPath = parsed?.rawPath ?? normalizeSlashes(rawInput).trim();
  if (!rawPath) return null;

  const line = overrideLine ?? parsed?.line;
  const endLine = overrideEndLine ?? parsed?.endLine;

  const { exactInWorkspace, fallbackRel } = splitDirectCandidates(rawPath, cwd);

  // 1. Try exact workspace-relative reads first (fast, exact).
  for (const candidate of exactInWorkspace) {
    try {
      const content = await api.readWorkspaceFile(cwd, candidate);
      return { relPath: content.path || candidate, line, endLine };
    } catch {
      // Not at this exact relative path — keep trying
    }
  }

  // 2. For explicit absolute / `~/` paths outside the workspace, try controlled external preview.
  if (exactInWorkspace.length === 0 && isExplicitExternalInput(rawPath)) {
    try {
      const extReq = toExternalFilePath(rawPath);
      const content = await api.readWorkspaceFile(cwd, extReq);
      return {
        relPath: content.path || extReq,
        line,
        endLine,
        preloaded: content,
      };
    } catch (err) {
      const blocked = externalPreviewError(err, rawPath);
      if (blocked) {
        return { relPath: "", line, endLine, blockedReason: blocked };
      }
    }
  }

  for (const candidate of fallbackRel) {
    try {
      const content = await api.readWorkspaceFile(cwd, candidate);
      return { relPath: content.path || candidate, line, endLine };
    } catch {
      // Not at this fallback relative path
    }
  }

  // Fallback: search workspace by filename and pick the best suffix match
  const fileName = rawPath.split("/").filter(Boolean).pop();
  if (!fileName) return null;

  try {
    const results = await api.searchWorkspaceFiles(cwd, fileName, true);
    const best = pickBestWorkspaceMatch(rawPath, results);
    if (best) {
      return { relPath: best, line, endLine };
    }
  } catch {
    // Search failed
  }

  return null;
}
