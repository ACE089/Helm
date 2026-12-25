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

export const LARGE_HIGHLIGHT_LINE_THRESHOLD = 600;
export const LARGE_HIGHLIGHT_CHAR_THRESHOLD = 48_000;
const DEFAULT_PROGRESSIVE_CHUNK_SIZE = 500;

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
const HTML_ENTITY_STICKY_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/y;

const JAVA_SCRATCH_CAP = 4096;
const SCRATCH_CAN_WRAP = new Uint8Array(JAVA_SCRATCH_CAP);
const SCRATCH_HTML_START = new Int32Array(JAVA_SCRATCH_CAP);
const SCRATCH_HTML_END = new Int32Array(JAVA_SCRATCH_CAP);

/** Return the `.hljs` container class list for a file/language (adds `hl-java` for Java). */
export function highlightContainerClass(opts: {
  language?: string | null;
  filePath?: string | null;
}): string {
  return resolveHighlightLanguage(opts.language, opts.filePath) === "java" ? "hljs hl-java" : "hljs";
}

function isIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPartCode(c: number): boolean {
  return isIdentStartCode(c) || (c >= 48 && c <= 57);
}

function skipWs(text: string, pos: number): number {
  while (pos < text.length) {
    const c = text.charCodeAt(pos);
    if (c !== 32 && c !== 9) break;
    pos += 1;
  }
  return pos;
}

function readIdent(text: string, pos: number): [string, number] | null {
  if (pos >= text.length || !isIdentStartCode(text.charCodeAt(pos))) return null;
  let end = pos + 1;
  while (end < text.length && isIdentPartCode(text.charCodeAt(end))) end += 1;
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

function createJavaHtmlState(): JavaHtmlState {
  return {
    protectedDepth: 0,
    commentOrStringDepth: 0,
    hlSpanDepth: 0,
    stack: [],
  };
}

function isHlSpanClass(name: string): boolean {
  return (
    name === "hl-const" ||
    name === "hl-field" ||
    name === "hl-method" ||
    name === "hl-static-call"
  );
}

function advanceTagStateRange(
  html: string,
  tagStart: number,
  tagEnd: number,
  state: JavaHtmlState,
): void {
  // Closing tag `</...>`
  if (tagStart + 1 < tagEnd && html.charCodeAt(tagStart + 1) === 47) {
    const popped = state.stack.pop();
    if (popped) {
      if (popped.isProtected) state.protectedDepth -= 1;
      if (popped.isCommentOrString) state.commentOrStringDepth -= 1;
      if (popped.isHlSpan) state.hlSpanDepth -= 1;
    }
    return;
  }
  // Self-closing tag `<.../>`
  if (tagEnd > tagStart + 1 && html.charCodeAt(tagEnd - 1) === 47) {
    return;
  }

  let isHlSpan = false;
  let isCommentOrString = false;
  let classCount = 0;
  let allUnprotected = true;

  const classAttrIdx = html.indexOf('class="', tagStart + 1);
  if (classAttrIdx !== -1 && classAttrIdx < tagEnd) {
    let pos = classAttrIdx + 7;
    const quoteEnd = html.indexOf('"', pos);
    const limit = quoteEnd !== -1 && quoteEnd < tagEnd ? quoteEnd : tagEnd;
    while (pos < limit) {
      while (pos < limit && html.charCodeAt(pos) <= 32) pos += 1;
      if (pos >= limit) break;
      let end = pos + 1;
      while (end < limit && html.charCodeAt(end) > 32) end += 1;
      const token = html.slice(pos, end);
      classCount += 1;
      if (!isHlSpan && isHlSpanClass(token)) isHlSpan = true;
      if (!isCommentOrString && JAVA_COMMENT_OR_STRING_SCOPES.has(token)) {
        isCommentOrString = true;
      }
      if (allUnprotected && !UNPROTECTED_JAVA_SCOPES.has(token)) {
        allUnprotected = false;
      }
      pos = end;
    }
  }

  const isProtected = classCount === 0 || !allUnprotected;
  state.stack.push({ isProtected, isCommentOrString, isHlSpan });
  if (isProtected) state.protectedDepth += 1;
  if (isCommentOrString) state.commentOrStringDepth += 1;
  if (isHlSpan) state.hlSpanDepth += 1;
}

function advanceTagsOnly(lineHtml: string, fromPos: number, state: JavaHtmlState): void {
  let pos = lineHtml.indexOf("<", fromPos);
  while (pos !== -1) {
    const end = lineHtml.indexOf(">", pos + 1);
    if (end === -1) break;
    advanceTagStateRange(lineHtml, pos, end, state);
    pos = lineHtml.indexOf("<", end + 1);
  }
}

function startsWithKeywordFollowedByWs(text: string, pos: number, keyword: string): boolean {
  if (!text.startsWith(keyword, pos)) return false;
  const nextPos = pos + keyword.length;
  if (nextPos >= text.length) return false;
  const nextCode = text.charCodeAt(nextPos);
  return nextCode === 32 || nextCode === 9;
}

function isFastImportOrPackageLine(lineHtml: string, lead: number): boolean {
  if (
    startsWithKeywordFollowedByWs(lineHtml, lead, "import") ||
    startsWithKeywordFollowedByWs(lineHtml, lead, "package")
  ) {
    return true;
  }
  const importSpan = '<span class="hljs-keyword">import</span>';
  if (lineHtml.startsWith(importSpan, lead)) {
    const after = lead + importSpan.length;
    if (after < lineHtml.length) {
      const c = lineHtml.charCodeAt(after);
      if (c === 32 || c === 9) return true;
    }
  }
  const packageSpan = '<span class="hljs-keyword">package</span>';
  if (lineHtml.startsWith(packageSpan, lead)) {
    const after = lead + packageSpan.length;
    if (after < lineHtml.length) {
      const c = lineHtml.charCodeAt(after);
      if (c === 32 || c === 9) return true;
    }
  }
  return false;
}

function enhanceJavaLine(lineHtml: string, state: JavaHtmlState): string {
  const len = lineHtml.length;
  if (len === 0) return lineHtml;

  const startedInCommentOrString = state.commentOrStringDepth > 0;
  const firstLt = lineHtml.indexOf("<");

  // Fast-path: no tags at all on this line, so `state` cannot change.
  if (firstLt === -1) {
    if (state.protectedDepth > 0 || state.hlSpanDepth > 0 || startedInCommentOrString) {
      return lineHtml;
    }
  }

  let scanStart = 0;

  // Fast-path: line starts inside a comment or multiline string.
  // Advance tag stack cleanly and bail without allocations if it stays in comment/string to EOL.
  if (startedInCommentOrString) {
    let pos = firstLt;
    while (pos !== -1) {
      const end = lineHtml.indexOf(">", pos + 1);
      if (end === -1) return lineHtml;
      advanceTagStateRange(lineHtml, pos, end, state);
      pos = end + 1;
      if (state.commentOrStringDepth === 0) {
        if (pos >= len) return lineHtml;
        scanStart = pos;
        break;
      }
      pos = lineHtml.indexOf("<", pos);
    }
    if (pos === -1) return lineHtml;
  } else {
    // Fast-path: `import ...` / `package ...` lines never declare fields/methods/constants.
    const lead = skipWs(lineHtml, 0);
    if (lead >= len) return lineHtml;
    if (isFastImportOrPackageLine(lineHtml, lead)) {
      if (firstLt !== -1) advanceTagsOnly(lineHtml, firstLt, state);
      return lineHtml;
    }
  }

  const needAlloc = len + 1 > JAVA_SCRATCH_CAP;
  const canWrapAt = needAlloc ? new Uint8Array(len + 1) : SCRATCH_CAN_WRAP;
  const htmlStartAt = needAlloc ? new Int32Array(len + 1) : SCRATCH_HTML_START;
  const htmlEndAt = needAlloc ? new Int32Array(len + 1) : SCRATCH_HTML_END;

  const plainParts: string[] = [];
  let plainLen = 0;
  let hasWrappableIdent = false;
  let hasUpper = false;
  let hasDot = false;
  let hasOpenParen = false;

  if (startedInCommentOrString) {
    // Preserve leading word boundary after the skipped comment/string prefix.
    plainParts.push(" ");
    canWrapAt[0] = 0;
    htmlStartAt[0] = 0;
    htmlEndAt[0] = 0;
    plainLen = 1;
  }

  let i = scanStart;
  while (i < len) {
    const code = lineHtml.charCodeAt(i);
    if (code === 60) {
      const end = lineHtml.indexOf(">", i + 1);
      if (end === -1) break;
      advanceTagStateRange(lineHtml, i, end, state);
      i = end + 1;
      continue;
    }

    if (state.commentOrStringDepth > 0) {
      // Collapse any hidden comment/string text run up to the next `<` into a single space.
      const nextLt = lineHtml.indexOf("<", i);
      const runEnd = nextLt === -1 ? len : nextLt;
      plainParts.push(" ");
      canWrapAt[plainLen] = 0;
      htmlStartAt[plainLen] = i;
      htmlEndAt[plainLen] = runEnd;
      plainLen += 1;
      i = runEnd;
      continue;
    }

    if (code === 38) {
      HTML_ENTITY_STICKY_RE.lastIndex = i;
      const entityMatch = HTML_ENTITY_STICKY_RE.exec(lineHtml);
      if (entityMatch) {
        const entity = entityMatch[0];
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
        plainParts.push(decoded);
        canWrapAt[plainLen] = 0;
        htmlStartAt[plainLen] = i;
        htmlEndAt[plainLen] = i + entity.length;
        plainLen += 1;
        i += entity.length;
        continue;
      }
      const canWrap = state.protectedDepth === 0 && state.hlSpanDepth === 0 ? 1 : 0;
      plainParts.push("&");
      canWrapAt[plainLen] = canWrap;
      htmlStartAt[plainLen] = i;
      htmlEndAt[plainLen] = i + 1;
      plainLen += 1;
      i += 1;
      continue;
    }

    const canWrap = state.protectedDepth === 0 && state.hlSpanDepth === 0 ? 1 : 0;
    const runStart = i;
    while (i < len) {
      const c = lineHtml.charCodeAt(i);
      if (c === 60 || c === 38) break;
      if (canWrap === 1 && !hasWrappableIdent && isIdentStartCode(c)) {
        hasWrappableIdent = true;
      }
      if (c >= 65 && c <= 90) hasUpper = true;
      else if (c === 46) hasDot = true;
      else if (c === 40) hasOpenParen = true;
      canWrapAt[plainLen] = canWrap;
      htmlStartAt[plainLen] = i;
      htmlEndAt[plainLen] = i + 1;
      plainLen += 1;
      i += 1;
    }
    plainParts.push(lineHtml.slice(runStart, i));
  }

  if (plainLen === 0 || !hasWrappableIdent) return lineHtml;

  const parsePlain = plainParts.length === 1 ? plainParts[0] : plainParts.join("");

  if (!startedInCommentOrString) {
    const plainLead = skipWs(parsePlain, 0);
    if (
      startsWithKeywordFollowedByWs(parsePlain, plainLead, "import") ||
      startsWithKeywordFollowedByWs(parsePlain, plainLead, "package")
    ) {
      return lineHtml;
    }
  }

  const targets: JavaHighlightSpan[] = [];
  const canWrapRange = (start: number, end: number): boolean => {
    if (start < 0 || end <= start || end > plainLen) return false;
    for (let idx = start; idx < end; idx += 1) {
      if (canWrapAt[idx] === 0) return false;
    }
    return true;
  };
  const overlapsExisting = (start: number, end: number): boolean => {
    for (let t = 0; t < targets.length; t += 1) {
      if (start < targets[t].end && end > targets[t].start) return true;
    }
    return false;
  };

  if (!startedInCommentOrString) {
    const memberDecl = findJavaMemberDeclaration(parsePlain);
    if (memberDecl && canWrapRange(memberDecl.start, memberDecl.end)) {
      targets.push(memberDecl);
    }
  }

  if (hasDot && (parsePlain.includes("this.") || parsePlain.includes("super."))) {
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
  }

  if (hasDot && hasOpenParen && hasUpper) {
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
  }

  if (hasUpper) {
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
  }

  if (targets.length === 0) return lineHtml;

  if (targets.length > 1) {
    targets.sort((a, b) => a.start - b.start);
  }
  let out = "";
  let cursor = 0;
  for (let t = 0; t < targets.length; t += 1) {
    const target = targets[t];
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
  const state = createJavaHtmlState();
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
  let openPrefix = "";
  let lineStart = 0;
  let i = 0;
  const len = html.length;
  let nextLt = html.indexOf("<", 0);
  let nextNl = html.indexOf("\n", 0);

  while (i < len) {
    if (nextNl !== -1 && (nextLt === -1 || nextNl < nextLt)) {
      const segment = html.slice(lineStart, nextNl);
      if (openTags.length > 0) {
        lines.push(openPrefix + segment + "</span>".repeat(openTags.length));
        openPrefix = openTags.join("");
      } else {
        lines.push(openPrefix.length > 0 ? openPrefix + segment : segment);
        openPrefix = "";
      }
      i = nextNl + 1;
      lineStart = i;
      nextNl = html.indexOf("\n", i);
      continue;
    }

    if (nextLt !== -1) {
      const closeIdx = html.indexOf(">", nextLt + 1);
      if (closeIdx === -1) {
        break;
      }
      if (html.charCodeAt(nextLt + 1) === 47) {
        if (openTags.length > 0) openTags.pop();
      } else if (html.charCodeAt(closeIdx - 1) !== 47) {
        openTags.push(html.slice(nextLt, closeIdx + 1));
      }
      i = closeIdx + 1;
      nextLt = html.indexOf("<", i);
      if (nextNl !== -1 && nextNl < i) {
        nextNl = html.indexOf("\n", i);
      }
      continue;
    }

    break;
  }

  const tail = html.slice(lineStart);
  lines.push(openPrefix.length > 0 ? openPrefix + tail : tail);
  return lines;
}

function escapeHtmlPlain(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildHighlightBatch(
  lines: readonly string[],
  start: number,
): { end: number; batch: string[] } {
  let end = start;
  let chars = 0;
  const batch: string[] = [];
  while (end < lines.length && end - start < MAX_HIGHLIGHT_LINES) {
    const line = lines[end];
    // An oversized fixture/string line must not disable the surrounding code.
    // Retain both ends so a long text-block/comment line can still close its
    // token before the next normal line. Only this line renders as plain text.
    const safe =
      line.length > MAX_SINGLE_LINE_CHARS
        ? line.slice(0, MAX_SINGLE_LINE_CHARS / 2) + line.slice(-MAX_SINGLE_LINE_CHARS / 2)
        : line;
    if (batch.length && chars + safe.length + 1 > MAX_HIGHLIGHT_CHARS) break;
    batch.push(safe);
    chars += safe.length + 1;
    end += 1;
  }
  return { end, batch };
}

/**
 * Return true when a file is large enough to benefit from viewport-first slice highlighting
 * followed by cancellable asynchronous full-file highlighting.
 */
export function shouldUseProgressiveHighlight(
  lines: readonly string[],
  charCount?: number,
): boolean {
  if (lines.length > LARGE_HIGHLIGHT_LINE_THRESHOLD) return true;
  if (charCount !== undefined) {
    return charCount > LARGE_HIGHLIGHT_CHAR_THRESHOLD;
  }
  let total = lines.length > 0 ? lines.length - 1 : 0;
  for (let i = 0; i < lines.length; i += 1) {
    total += lines[i].length;
    if (total > LARGE_HIGHLIGHT_CHAR_THRESHOLD) return true;
  }
  return false;
}

/**
 * Synchronously highlight only a clamped `[startIndex, endIndex)` slice of lines for instant
 * viewport-first painting on large files. Returns a Map from 0-based file line index to HTML,
 * or `null` if the language is unsupported.
 */
export function highlightCodeSlice(
  lines: readonly string[],
  startIndex: number,
  endIndex: number,
  opts: { language?: string | null; filePath?: string | null },
): Map<number, string> | null {
  const lang = resolveHighlightLanguage(opts.language, opts.filePath);
  if (!lang) return null;

  const start = Number.isFinite(startIndex)
    ? Math.max(0, Math.min(lines.length, Math.floor(startIndex)))
    : 0;
  const end = Number.isFinite(endIndex)
    ? Math.max(start, Math.min(lines.length, Math.floor(endIndex)))
    : start;

  const result = new Map<number, string>();
  if (start >= end) return result;

  const highlighted = highlightCodeLines(lines.slice(start, end), { language: lang });
  if (!highlighted) return null;

  for (let i = 0; i < highlighted.length; i += 1) {
    result.set(start + i, highlighted[i]);
  }
  return result;
}

function yieldFrame(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, 0);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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

  const output: string[] = [];
  let start = 0;
  while (start < lines.length) {
    const { end, batch } = buildHighlightBatch(lines, start);
    let split: string[] | null = null;
    try {
      const result = hljs.highlight(batch.join("\n"), { language: lang, ignoreIllegals: true });
      split = splitHighlightedHtmlIntoLines(
        lang === "java" ? enhanceJavaHtml(result.value) : result.value,
      );
      if (split.length !== batch.length) split = null;
    } catch {
      // Keep other bounded batches highlighted if one grammar fails.
    }
    for (let index = start; index < end; index += 1) {
      output.push(
        lines[index].length > MAX_SINGLE_LINE_CHARS || !split
          ? escapeHtmlPlain(lines[index])
          : split[index - start],
      );
    }
    start = end;
  }
  return output;
}

/**
 * Cancellable, frame-yielded version of `highlightCodeLines`.
 * Produces exact line-for-line parity with `highlightCodeLines` while yielding to the main thread
 * on large files so frame 0 paints immediately and rapid tab switches cancel cleanly.
 */
export async function highlightCodeLinesAsync(
  lines: readonly string[],
  opts: {
    language?: string | null;
    filePath?: string | null;
    signal?: AbortSignal;
    chunkSize?: number;
  },
): Promise<string[] | null> {
  if (opts.signal?.aborted) return null;

  const lang = resolveHighlightLanguage(opts.language, opts.filePath);
  if (!lang) return null;

  if (!shouldUseProgressiveHighlight(lines)) {
    return highlightCodeLines(lines, { language: lang });
  }

  // Yield before heavy work so frame 0 (plain text or viewport slice) can paint first.
  await yieldFrame(opts.signal);
  if (opts.signal?.aborted) return null;

  const chunkSize =
    opts.chunkSize !== undefined && Number.isFinite(opts.chunkSize)
      ? Math.max(1, Math.floor(opts.chunkSize))
      : DEFAULT_PROGRESSIVE_CHUNK_SIZE;

  const output: string[] = [];
  let start = 0;
  while (start < lines.length) {
    if (opts.signal?.aborted) return null;
    const { end, batch } = buildHighlightBatch(lines, start);

    let split: string[] | null = null;
    try {
      const result = hljs.highlight(batch.join("\n"), { language: lang, ignoreIllegals: true });
      await yieldFrame(opts.signal);
      if (opts.signal?.aborted) return null;

      let htmlValue = result.value;
      if (lang === "java") {
        const rawLines = htmlValue.split("\n");
        const state = createJavaHtmlState();
        for (let offset = 0; offset < rawLines.length; offset += chunkSize) {
          if (opts.signal?.aborted) return null;
          const limit = Math.min(rawLines.length, offset + chunkSize);
          for (let idx = offset; idx < limit; idx += 1) {
            rawLines[idx] = enhanceJavaLine(rawLines[idx], state);
          }
          if (limit < rawLines.length) {
            await yieldFrame(opts.signal);
            if (opts.signal?.aborted) return null;
          }
        }
        htmlValue = rawLines.join("\n");
      }

      split = splitHighlightedHtmlIntoLines(htmlValue);
      if (split.length !== batch.length) split = null;
    } catch {
      // Keep other bounded batches highlighted if one grammar fails.
    }

    for (let index = start; index < end; index += 1) {
      output.push(
        lines[index].length > MAX_SINGLE_LINE_CHARS || !split
          ? escapeHtmlPlain(lines[index])
          : split[index - start],
      );
    }
    start = end;

    if (start < lines.length) {
      await yieldFrame(opts.signal);
      if (opts.signal?.aborted) return null;
    }
  }

  return opts.signal?.aborted ? null : output;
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
