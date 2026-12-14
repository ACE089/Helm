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

const MAX_HIGHLIGHT_CHARS = 320_000;
const MAX_HIGHLIGHT_LINES = 6_000;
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
const JAVA_CONSTANT_PATTERN = /&#?\w+;|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\b/g;

function enhanceJavaText(text: string): string {
  return text.replace(JAVA_CONSTANT_PATTERN, (match) =>
    match.startsWith("&") || match.length < 2 ? match : `<span class="hl-const">${match}</span>`,
  );
}

/** Wrap ALL_CAPS identifiers sitting in plain code (outside strings, comments, annotations, etc.). */
export function enhanceJavaHtml(html: string): string {
  let out = "";
  let protectedDepth = 0;
  const stack: boolean[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] === "<") {
      const end = html.indexOf(">", i);
      if (end === -1) {
        out += html.slice(i);
        break;
      }
      const tag = html.slice(i, end + 1);
      if (tag.startsWith("</")) {
        if (stack.pop()) protectedDepth -= 1;
      } else if (!tag.endsWith("/>")) {
        const classes = /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [];
        const isProtected = !classes.every((name) => UNPROTECTED_JAVA_SCOPES.has(name));
        stack.push(isProtected);
        if (isProtected) protectedDepth += 1;
      }
      out += tag;
      i = end + 1;
      continue;
    }
    const next = html.indexOf("<", i);
    const chunk = html.slice(i, next === -1 ? html.length : next);
    out += protectedDepth > 0 ? chunk : enhanceJavaText(chunk);
    i += chunk.length;
  }
  return out;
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
  if (lines.length > MAX_HIGHLIGHT_LINES) return null;

  const lang = resolveHighlightLanguage(opts.language, opts.filePath);
  if (!lang) return null;

  let totalChars = 0;
  for (const line of lines) {
    if (line.length > MAX_SINGLE_LINE_CHARS) return null;
    totalChars += line.length + 1;
    if (totalChars > MAX_HIGHLIGHT_CHARS) return null;
  }

  try {
    const joined = lines.join("\n");
    const result = hljs.highlight(joined, { language: lang, ignoreIllegals: true });
    const split = splitHighlightedHtmlIntoLines(lang === "java" ? enhanceJavaHtml(result.value) : result.value);
    if (split.length !== lines.length) return null;
    return split;
  } catch {
    return null;
  }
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
