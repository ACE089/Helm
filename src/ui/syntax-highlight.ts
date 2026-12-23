import hljs from "highlight.js/lib/common";
import cmake from "highlight.js/lib/languages/cmake";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import groovy from "highlight.js/lib/languages/groovy";
import nginx from "highlight.js/lib/languages/nginx";
import powershell from "highlight.js/lib/languages/powershell";
import properties from "highlight.js/lib/languages/properties";
import protobuf from "highlight.js/lib/languages/protobuf";
import scala from "highlight.js/lib/languages/scala";

hljs.registerLanguage("cmake", cmake);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("groovy", groovy);
hljs.registerLanguage("nginx", nginx);
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("properties", properties);
hljs.registerLanguage("protobuf", protobuf);
hljs.registerLanguage("scala", scala);

const MAX_HIGHLIGHT_CHARS = 1_048_576;
const MAX_HIGHLIGHT_LINES = 20_000;
const MAX_SINGLE_LINE_CHARS = 10_000;

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  pyi: "python",
  rs: "rust",
  rb: "ruby",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  yml: "yaml",
  toml: "ini",
  conf: "ini",
  cfg: "ini",
  env: "ini",
  html: "xml",
  htm: "xml",
  svg: "xml",
  plist: "xml",
  iml: "xml",
  jsp: "xml",
  vue: "xml",
  svelte: "xml",
  xhtml: "xml",
  jsonc: "json",
  json5: "json",
  md: "markdown",
  mdx: "markdown",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  h: "c",
  m: "objectivec",
  mm: "objectivec",
  gql: "graphql",
  patch: "diff",
  gradle: "groovy",
  proto: "protobuf",
  ps1: "powershell",
  psm1: "powershell",
  pl: "perl",
  pm: "perl",
  docker: "dockerfile",
};

const EXACT_FILENAMES: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  "cmakelists.txt": "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  jenkinsfile: "groovy",
  vagrantfile: "ruby",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".bash_profile": "bash",
  ".profile": "bash",
  ".gitignore": "ini",
  ".dockerignore": "ini",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  ".env": "ini",
};

/** Resolve a highlight.js registered language name from an explicit hint and/or file path. */
export function resolveHighlightLanguage(
  language?: string | null,
  filePath?: string | null,
): string | null {
  const tryLang = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const lower = raw.trim().toLowerCase();
    if (!lower || lower === "text" || lower === "plaintext" || lower === "txt") return null;
    const mapped = LANGUAGE_ALIASES[lower] ?? lower;
    return hljs.getLanguage(mapped) ? mapped : null;
  };

  const fromHint = tryLang(language);
  if (fromHint) return fromHint;

  if (!filePath) return null;
  const normalized = filePath.replaceAll("\\", "/");
  const fileName = normalized.split("/").pop() ?? normalized;
  const lowerName = fileName.toLowerCase();

  if (lowerName in EXACT_FILENAMES) {
    return tryLang(EXACT_FILENAMES[lowerName]);
  }
  if (lowerName.startsWith("dockerfile.")) {
    return tryLang("dockerfile");
  }
  if (lowerName.startsWith(".env.")) {
    return tryLang("ini");
  }
  if (lowerName.endsWith(".d.ts")) {
    return tryLang("typescript");
  }

  const dot = lowerName.lastIndexOf(".");
  if (dot > 0 && dot < lowerName.length - 1) {
    const ext = lowerName.slice(dot + 1);
    return tryLang(ext);
  }
  return null;
}

const UNPROTECTED_JAVA_SCOPES = new Set(["hljs-params", "hljs-subst", "hljs-variable"]);
const JAVA_COMMENT_OR_STRING_SCOPES = new Set([
  "hljs-comment",
  "hljs-doctag",
  "hljs-quote",
  "hljs-string",
  "hljs-regexp",
]);
const JAVA_FIELD_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "final",
  "volatile",
  "transient",
]);
const JAVA_MEMBER_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "volatile",
  "transient",
]);
const JAVA_NON_TYPE_KEYWORDS = new Set([
  "abstract",
  "case",
  "catch",
  "class",
  "default",
  "enum",
  "extends",
  "if",
  "implements",
  "import",
  "interface",
  "native",
  "new",
  "package",
  "record",
  "return",
  "sealed",
  "strictfp",
  "switch",
  "synchronized",
  "throw",
  "throws",
  "try",
  "void",
  "while",
  "for",
]);
const JAVA_IDENT_KEYWORDS = new Set([
  ...JAVA_FIELD_MODIFIERS,
  ...JAVA_NON_TYPE_KEYWORDS,
  "instanceof",
  "this",
  "super",
  "true",
  "false",
  "null",
]);
const JAVA_METHOD_MODIFIERS = new Set([
  ...JAVA_FIELD_MODIFIERS,
  "abstract",
  "default",
  "native",
  "synchronized",
  "strictfp",
]);
const JAVA_ALL_CAPS_RE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\b/g;
const JAVA_THIS_FIELD_RE = /\b(?:this|super)\.([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
const JAVA_STATIC_CALL_RE = /\b([A-Z][A-Za-z0-9_$]*[a-z][A-Za-z0-9_$]*)\.([a-z_$][A-Za-z0-9_$]*)\s*\(/g;
const HTML_ENTITY_RE = /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/;

/** Return the `.hljs` container class list for a file/language (adds `hl-java` for Java). */
export function highlightContainerClass(opts: {
  language?: string | null;
  filePath?: string | null;
}): string {
  return resolveHighlightLanguage(opts.language, opts.filePath) === "java" ? "hljs hl-java" : "hljs";
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function skipWs(text: string, pos: number): number {
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
  return pos;
}

function readIdent(text: string, pos: number): [string, number] | null {
  if (pos >= text.length || !isIdentStart(text[pos])) return null;
  let end = pos + 1;
  while (end < text.length && isIdentPart(text[end])) end += 1;
  return [text.slice(pos, end), end];
}

function skipBalanced(text: string, pos: number, open: string, close: string): number {
  if (text[pos] !== open) return -1;
  let depth = 0;
  let i = pos;
  while (i < text.length) {
    if (text[i] === open) depth += 1;
    else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function skipLeadingAnnotations(text: string, start: number): number {
  let pos = skipWs(text, start);
  while (pos < text.length && text[pos] === "@") {
    const ident = readIdent(text, pos + 1);
    if (!ident) break;
    pos = ident[1];
    while (pos < text.length && text[pos] === ".") {
      const seg = readIdent(text, pos + 1);
      if (!seg) break;
      pos = seg[1];
    }
    const afterWs = skipWs(text, pos);
    if (text[afterWs] === "(") {
      const closed = skipBalanced(text, afterWs, "(", ")");
      if (closed === -1) break;
      pos = closed;
    }
    pos = skipWs(text, pos);
  }
  return pos;
}

function findJavaMemberDeclaration(
  plain: string,
): { start: number; end: number; className: "hl-const" | "hl-field" | "hl-method" } | null {
  let pos = skipLeadingAnnotations(plain, 0);
  let hasMemberModifier = false;
  let hasOnlyFieldModifiers = true;
  let isStatic = false;

  while (pos < plain.length) {
    pos = skipLeadingAnnotations(plain, pos);
    const token = readIdent(plain, pos);
    if (!token || !JAVA_METHOD_MODIFIERS.has(token[0])) break;
    if (JAVA_MEMBER_MODIFIERS.has(token[0])) hasMemberModifier = true;
    if (!JAVA_FIELD_MODIFIERS.has(token[0])) hasOnlyFieldModifiers = false;
    if (token[0] === "static") isStatic = true;
    const nextPos = skipWs(plain, token[1]);
    if (nextPos === token[1]) return null;
    pos = nextPos;
  }

  // Optional method type parameters (e.g. `public static <T> T[] toArray(...)`)
  pos = skipLeadingAnnotations(plain, pos);
  if (plain[pos] === "<") {
    const closed = skipBalanced(plain, pos, "<", ">");
    if (closed === -1) return null;
    hasOnlyFieldModifiers = false;
    pos = skipWs(plain, closed);
  }

  pos = skipLeadingAnnotations(plain, pos);
  const typeHead = readIdent(plain, pos);
  if (!typeHead) return null;
  if (JAVA_NON_TYPE_KEYWORDS.has(typeHead[0]) && typeHead[0] !== "void") return null;
  const isVoidReturn = typeHead[0] === "void";
  pos = typeHead[1];

  // Qualified type segments and balanced generic arguments (e.g. Map<String, List<Integer>>)
  while (pos < plain.length) {
    if (plain[pos] === ".") {
      const seg = readIdent(plain, pos + 1);
      if (!seg) return null;
      pos = seg[1];
      continue;
    }
    if (plain[pos] === "<") {
      const closed = skipBalanced(plain, pos, "<", ">");
      if (closed === -1) return null;
      pos = closed;
      continue;
    }
    break;
  }

  // Optional array brackets on type (e.g. String[][])
  let hasArrayReturn = false;
  while (pos < plain.length) {
    const ws = skipWs(plain, pos);
    if (plain[ws] === "[") {
      const closeBracket = skipWs(plain, ws + 1);
      if (plain[closeBracket] !== "]") return null;
      hasArrayReturn = true;
      pos = closeBracket + 1;
    } else {
      break;
    }
  }

  const afterType = skipWs(plain, pos);
  if (afterType === pos) return null;

  const memberIdent = readIdent(plain, afterType);
  if (!memberIdent || JAVA_IDENT_KEYWORDS.has(memberIdent[0])) return null;

  let afterIdent = skipWs(plain, memberIdent[1]);
  // Method declaration fallback (e.g. array return types like `String[] getNames(...)` missed by hljs)
  if (plain[afterIdent] === "(") {
    if (hasArrayReturn || hasMemberModifier || isVoidReturn) {
      return {
        start: afterType,
        end: memberIdent[1],
        className: "hl-method",
      };
    }
    return null;
  }

  if (!hasMemberModifier || !hasOnlyFieldModifiers || isVoidReturn) return null;

  // Optional C-style array brackets after field name (e.g. int arr[];)
  while (plain[afterIdent] === "[") {
    const closeBracket = skipWs(plain, afterIdent + 1);
    if (plain[closeBracket] !== "]") return null;
    afterIdent = skipWs(plain, closeBracket + 1);
  }

  const terminator = plain[afterIdent];
  if (terminator !== "=" && terminator !== ";" && terminator !== ",") return null;

  return {
    start: afterType,
    end: memberIdent[1],
    className: isStatic ? "hl-const" : "hl-field",
  };
}

interface JavaHighlightSpan {
  start: number;
  end: number;
  className: "hl-const" | "hl-field" | "hl-method" | "hl-static-call";
}

interface JavaHtmlState {
  protectedDepth: number;
  commentOrStringDepth: number;
  hlSpanDepth: number;
  stack: { isProtected: boolean; isCommentOrString: boolean; isHlSpan: boolean }[];
}

function advanceTagState(tag: string, state: JavaHtmlState): void {
  if (tag.startsWith("</")) {
    const popped = state.stack.pop();
    if (popped) {
      if (popped.isProtected) state.protectedDepth -= 1;
      if (popped.isCommentOrString) state.commentOrStringDepth -= 1;
      if (popped.isHlSpan) state.hlSpanDepth -= 1;
    }
  } else if (!tag.endsWith("/>")) {
    const classes = /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/).filter(Boolean) ?? [];
    const isHlSpan = classes.some(
      (name) =>
        name === "hl-const" ||
        name === "hl-field" ||
        name === "hl-method" ||
        name === "hl-static-call",
    );
    const isCommentOrString = classes.some((name) => JAVA_COMMENT_OR_STRING_SCOPES.has(name));
    const isProtected =
      classes.length === 0 || !classes.every((name) => UNPROTECTED_JAVA_SCOPES.has(name));
    state.stack.push({ isProtected, isCommentOrString, isHlSpan });
    if (isProtected) state.protectedDepth += 1;
    if (isCommentOrString) state.commentOrStringDepth += 1;
    if (isHlSpan) state.hlSpanDepth += 1;
  }
}

function enhanceJavaLine(lineHtml: string, state: JavaHtmlState): string {
  const startedInCommentOrString = state.commentOrStringDepth > 0;
  let parsePlain = "";
  const canWrapAt: boolean[] = [];
  const htmlStartAt: number[] = [];
  const htmlEndAt: number[] = [];

  let i = 0;
  while (i < lineHtml.length) {
    if (lineHtml[i] === "<") {
      const end = lineHtml.indexOf(">", i);
      if (end === -1) break;
      advanceTagState(lineHtml.slice(i, end + 1), state);
      i = end + 1;
      continue;
    }

    const canWrap = state.protectedDepth === 0 && state.hlSpanDepth === 0;
    const hideFromParse = state.commentOrStringDepth > 0;

    if (lineHtml[i] === "&") {
      const entity = HTML_ENTITY_RE.exec(lineHtml.slice(i))?.[0];
      if (entity) {
        const decoded =
          entity === "&lt;"
            ? "<"
            : entity === "&gt;"
              ? ">"
              : entity === "&amp;"
                ? "&"
                : entity === "&quot;"
                  ? '"'
                  : entity === "&#x27;" || entity === "&#39;" || entity === "&apos;"
                    ? "'"
                    : " ";
        parsePlain += hideFromParse ? " " : decoded;
        canWrapAt.push(false);
        htmlStartAt.push(i);
        htmlEndAt.push(i + entity.length);
        i += entity.length;
        continue;
      }
    }

    parsePlain += hideFromParse ? " " : lineHtml[i];
    canWrapAt.push(canWrap);
    htmlStartAt.push(i);
    htmlEndAt.push(i + 1);
    i += 1;
  }

  if (parsePlain.length === 0) return lineHtml;

  const targets: JavaHighlightSpan[] = [];
  const canWrapRange = (start: number, end: number): boolean => {
    if (start < 0 || end <= start || end > canWrapAt.length) return false;
    for (let idx = start; idx < end; idx += 1) {
      if (!canWrapAt[idx]) return false;
    }
    return true;
  };
  const overlapsExisting = (start: number, end: number): boolean =>
    targets.some((t) => start < t.end && end > t.start);

  if (!startedInCommentOrString) {
    const memberDecl = findJavaMemberDeclaration(parsePlain);
    if (memberDecl && canWrapRange(memberDecl.start, memberDecl.end)) {
      targets.push(memberDecl);
    }
  }

  JAVA_THIS_FIELD_RE.lastIndex = 0;
  let thisMatch: RegExpExecArray | null;
  while ((thisMatch = JAVA_THIS_FIELD_RE.exec(parsePlain)) !== null) {
    const ident = thisMatch[1];
    const start = thisMatch.index + thisMatch[0].length - ident.length;
    const end = start + ident.length;
    const nextChar = parsePlain[skipWs(parsePlain, end)];
    if (nextChar === "(") continue;
    if (!canWrapRange(start, end) || overlapsExisting(start, end)) continue;
    const isAllCaps = ident.length >= 2 && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(ident);
    targets.push({ start, end, className: isAllCaps ? "hl-const" : "hl-field" });
  }

  JAVA_STATIC_CALL_RE.lastIndex = 0;
  let staticCallMatch: RegExpExecArray | null;
  while ((staticCallMatch = JAVA_STATIC_CALL_RE.exec(parsePlain)) !== null) {
    const methodName = staticCallMatch[2];
    const dotPos = staticCallMatch.index + staticCallMatch[1].length;
    const start = dotPos + 1;
    const end = start + methodName.length;
    if (!canWrapRange(start, end) || overlapsExisting(start, end)) continue;
    targets.push({ start, end, className: "hl-static-call" });
  }

  JAVA_ALL_CAPS_RE.lastIndex = 0;
  let constMatch: RegExpExecArray | null;
  while ((constMatch = JAVA_ALL_CAPS_RE.exec(parsePlain)) !== null) {
    const match = constMatch[0];
    if (match.length < 2) continue;
    const start = constMatch.index;
    const end = start + match.length;
    if (!canWrapRange(start, end) || overlapsExisting(start, end)) continue;
    targets.push({ start, end, className: "hl-const" });
  }

  if (targets.length === 0) return lineHtml;

  targets.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const target of targets) {
    const hStart = htmlStartAt[target.start];
    const hEnd = htmlEndAt[target.end - 1];
    if (hStart < cursor || hEnd - hStart !== target.end - target.start) continue;
    out += lineHtml.slice(cursor, hStart);
    out += `<span class="${target.className}">${lineHtml.slice(hStart, hEnd)}</span>`;
    cursor = hEnd;
  }
  out += lineHtml.slice(cursor);
  return out;
}

/**
 * Enhance highlight.js Java HTML to match IntelliJ IDEA:
 * - ALL_CAPS constants & enum constants -> `hl-const` (purple italic)
 * - `static` member fields (including camelCase like `log`) -> `hl-const` (purple italic)
 * - Instance member fields & `this.field` / `super.field` accesses -> `hl-field` (purple regular)
 */
export function enhanceJavaHtml(html: string): string {
  const state: JavaHtmlState = {
    protectedDepth: 0,
    commentOrStringDepth: 0,
    hlSpanDepth: 0,
    stack: [],
  };
  const lines = html.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    lines[i] = enhanceJavaLine(lines[i], state);
  }
  return lines.join("\n");
}

/**
 * Split highlight.js HTML output into one balanced HTML string per source line.
 * Any `<span>` tags that stay open across a newline (e.g. block comments or multiline strings)
 * are properly closed at line end and reopened at the start of the next line.
 */
export function splitHighlightedHtmlIntoLines(html: string): string[] {
  if (html.length === 0) return [""];

  const lines: string[] = [];
  const openTags: string[] = [];
  let current = "";
  let i = 0;

  while (i < html.length) {
    const ch = html[i];
    if (ch === "<") {
      const closeIdx = html.indexOf(">", i);
      if (closeIdx === -1) {
        current += html.slice(i);
        break;
      }
      const tag = html.slice(i, closeIdx + 1);
      if (tag.startsWith("</")) {
        if (openTags.length > 0) openTags.pop();
      } else if (!tag.endsWith("/>")) {
        openTags.push(tag);
      }
      current += tag;
      i = closeIdx + 1;
      continue;
    }

    if (ch === "\n") {
      if (openTags.length > 0) {
        current += "</span>".repeat(openTags.length);
      }
      lines.push(current);
      current = openTags.join("");
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  lines.push(current);
  return lines;
}

/**
 * Highlight an array of code lines together so multi-line tokens (comments, strings, annotations)
 * stay accurate, returning one balanced HTML string per line (or `null` if highlighting is skipped).
 */
export function highlightCodeLines(
  lines: readonly string[],
  opts: { language?: string | null; filePath?: string | null },
): string[] | null {
  if (lines.length === 0) return [];

  const lang = resolveHighlightLanguage(opts.language, opts.filePath);
  if (!lang) return null;

  const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const output: string[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let chars = 0;
    const batch: string[] = [];
    while (end < lines.length && end - start < MAX_HIGHLIGHT_LINES) {
      const line = lines[end];
      // An oversized fixture/string line must not disable the surrounding code.
      // Retain both ends so a long text-block/comment line can still close its
      // token before the next normal line. Only this line renders as plain text.
      const safe = line.length > MAX_SINGLE_LINE_CHARS
        ? line.slice(0, MAX_SINGLE_LINE_CHARS / 2) + line.slice(-MAX_SINGLE_LINE_CHARS / 2) : line;
      if (batch.length && chars + safe.length + 1 > MAX_HIGHLIGHT_CHARS) break;
      batch.push(safe);
      chars += safe.length + 1;
      end += 1;
    }
    let split: string[] | null = null;
    try {
      const result = hljs.highlight(batch.join("\n"), { language: lang, ignoreIllegals: true });
      split = splitHighlightedHtmlIntoLines(lang === "java" ? enhanceJavaHtml(result.value) : result.value);
      if (split.length !== batch.length) split = null;
    } catch {
      // Keep other bounded batches highlighted if one grammar fails.
    }
    for (let index = start; index < end; index += 1) {
      output.push(lines[index].length > MAX_SINGLE_LINE_CHARS || !split
        ? escape(lines[index]) : split[index - start]);
    }
    start = end;
  }
  return output;
}

export interface DiffLineLike {
  type: "context" | "add" | "del";
  text: string;
}

/**
 * Highlight a unified git diff hunk by highlighting the old-side (`context` + `del`) and
 * new-side (`context` + `add`) streams separately so multi-line constructs remain intact.
 */
export function highlightDiffHunkLines(
  lines: readonly DiffLineLike[],
  filePath: string,
): (string | null)[] | null {
  if (lines.length === 0) return [];
  const lang = resolveHighlightLanguage(null, filePath);
  if (!lang) return null;

  const oldIndices: number[] = [];
  const oldLines: string[] = [];
  const newIndices: number[] = [];
  const newLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.type === "del" || line.type === "context") {
      oldIndices.push(i);
      oldLines.push(line.text);
    }
    if (line.type === "add" || line.type === "context") {
      newIndices.push(i);
      newLines.push(line.text);
    }
  }

  const oldHtml = oldLines.length > 0 ? highlightCodeLines(oldLines, { language: lang }) : [];
  const newHtml = newLines.length > 0 ? highlightCodeLines(newLines, { language: lang }) : [];
  if (!oldHtml && !newHtml) return null;

  const output: (string | null)[] = new Array(lines.length).fill(null);
  if (oldHtml) {
    for (let i = 0; i < oldIndices.length; i += 1) {
      const idx = oldIndices[i];
      if (lines[idx].type === "del" || !newHtml) {
        output[idx] = oldHtml[i];
      }
    }
  }
  if (newHtml) {
    for (let i = 0; i < newIndices.length; i += 1) {
      output[newIndices[i]] = newHtml[i];
    }
  }
  return output;
}

/** Highlight simple `{ kind: "add" | "del" | "remove"; text: string }` diffs (used in session diffs & tool rows). */
export function highlightSimpleDiffLines(
  lines: readonly { kind: "add" | "del" | "remove"; text: string }[],
  filePath: string,
): (string | null)[] | null {
  if (lines.length === 0) return [];
  const lang = resolveHighlightLanguage(null, filePath);
  if (!lang) return null;

  const addIndices: number[] = [];
  const addLines: string[] = [];
  const delIndices: number[] = [];
  const delLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind === "add") {
      addIndices.push(i);
      addLines.push(lines[i].text);
    } else {
      delIndices.push(i);
      delLines.push(lines[i].text);
    }
  }

  const addHtml = addLines.length > 0 ? highlightCodeLines(addLines, { language: lang }) : [];
  const delHtml = delLines.length > 0 ? highlightCodeLines(delLines, { language: lang }) : [];
  if (!addHtml && !delHtml) return null;

  const output: (string | null)[] = new Array(lines.length).fill(null);
  if (addHtml) {
    for (let i = 0; i < addIndices.length; i += 1) {
      output[addIndices[i]] = addHtml[i];
    }
  }
  if (delHtml) {
    for (let i = 0; i < delIndices.length; i += 1) {
      output[delIndices[i]] = delHtml[i];
    }
  }
  return output;
}

export interface SplitRowLike {
  left: { kind: "context" | "del" | "empty"; text: string };
  right: { kind: "context" | "add" | "empty"; text: string };
}

/** Highlight both sides of a side-by-side split diff hunk independently with full multiline context. */
export function highlightSplitDiffRows(
  rows: readonly SplitRowLike[],
  filePath: string,
): { left: (string | null)[]; right: (string | null)[] } | null {
  if (rows.length === 0) return { left: [], right: [] };
  const lang = resolveHighlightLanguage(null, filePath);
  if (!lang) return null;

  const leftIndices: number[] = [];
  const leftLines: string[] = [];
  const rightIndices: number[] = [];
  const rightLines: string[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].left.kind !== "empty") {
      leftIndices.push(i);
      leftLines.push(rows[i].left.text);
    }
    if (rows[i].right.kind !== "empty") {
      rightIndices.push(i);
      rightLines.push(rows[i].right.text);
    }
  }

  const leftHtml = leftLines.length > 0 ? highlightCodeLines(leftLines, { language: lang }) : [];
  const rightHtml = rightLines.length > 0 ? highlightCodeLines(rightLines, { language: lang }) : [];
  if (!leftHtml && !rightHtml) return null;

  const leftOut: (string | null)[] = new Array(rows.length).fill(null);
  const rightOut: (string | null)[] = new Array(rows.length).fill(null);

  if (leftHtml) {
    for (let i = 0; i < leftIndices.length; i += 1) {
      leftOut[leftIndices[i]] = leftHtml[i];
    }
  }
  if (rightHtml) {
    for (let i = 0; i < rightIndices.length; i += 1) {
      rightOut[rightIndices[i]] = rightHtml[i];
    }
  }
  return { left: leftOut, right: rightOut };
}
