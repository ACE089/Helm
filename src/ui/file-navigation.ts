import type { WorkspaceFileEntry } from "../bridge/types";

export interface FileReference {
  start: number;
  end: number;
  query: string;
  targetPath?: string;
  typeName?: string;
  member?: string;
  jdkPath?: string;
  suffix?: boolean;
  exts?: readonly string[];
  sourceDir?: string;
}

const SCRIPT_EXTS = ["ts", "tsx", "d.ts", "js", "jsx", "mjs", "cjs", "mts", "cts", "json", "vue", "svelte", "css", "scss"];
const JVM_EXTS: Record<string, readonly string[]> = {
  java: ["java", "kt"],
  kt: ["kt", "java"],
  kts: ["kt", "java"],
  scala: ["scala", "java"],
  groovy: ["groovy", "java"],
};
const SCRIPT_SOURCE_EXT = /\.(?:[mc]?[jt]sx?|vue|svelte)$/i;
const TYPE_NAME = /^[A-Z][A-Za-z0-9_]*$/;
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const PATH_WITH_EXT = /^[\w@.+-]+(?:\/[\w@.+-]+)+\.[A-Za-z0-9]+$/;

function dirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

function extname(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function stripExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}

export function normalizeRelativePath(baseDir: string, raw: string): string | null {
  const segments = raw.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? segments.join("/") : null;
}

interface ImportEntry {
  scriptPath?: string;
  javaPackage?: string;
  staticOwner?: { type: string; pkg: string };
}

const importIndexCache = new WeakMap<readonly string[], Map<string, ImportEntry>>();
const SCRIPT_IMPORT = /\bimport\s+(?:type\s+)?([^'";]*?)\s+from\s*(['"])([^'"]+)\2/;
const JAVA_IMPORT = /^\s*import\s+(static\s+)?([\w.]+)\s*;/;

function importIndex(lines: readonly string[]): Map<string, ImportEntry> {
  const cached = importIndexCache.get(lines);
  if (cached) return cached;
  const index = new Map<string, ImportEntry>();
  for (const line of lines) {
    if (line.length > 600) continue;
    const java = JAVA_IMPORT.exec(line);
    if (java) {
      const segments = java[2].split(".");
      const name = segments[segments.length - 1];
      if (java[1]) {
        const owner = segments[segments.length - 2];
        if (owner && TYPE_NAME.test(owner) && CONSTANT_NAME.test(name) && !index.has(name)) {
          index.set(name, { staticOwner: { type: owner, pkg: segments.slice(0, -2).join("/") } });
        }
      } else if (TYPE_NAME.test(name) && !index.has(name)) {
        index.set(name, { javaPackage: segments.slice(0, -1).join("/") });
      }
      continue;
    }
    const script = SCRIPT_IMPORT.exec(line);
    if (script) {
      for (const match of script[1].matchAll(/[A-Za-z_$][\w$]*/g)) {
        if (match[0] === "as" || match[0] === "type") continue;
        if (!index.has(match[0])) index.set(match[0], { scriptPath: script[3] });
      }
    }
  }
  importIndexCache.set(lines, index);
  return index;
}

function quotedSpanAt(line: string, offset: number): { start: number; end: number; quote: string } | null {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += line[j] === "\\" ? 2 : 1;
      if (j >= line.length) return null;
      if (offset > i && offset <= j) return { start: i + 1, end: j, quote: ch };
      i = j + 1;
    } else if (ch === "/" && line[i + 1] === "/") {
      return null;
    } else {
      i += 1;
    }
  }
  return null;
}

function pathReference(content: string, start: number, end: number, sourcePath: string): FileReference | null {
  if (/\s|[:*?<>|]|\/\//.test(content) || content.length < 2) return null;
  const relative = content.startsWith("./") || content.startsWith("../");
  if (!relative && !PATH_WITH_EXT.test(content)) return null;
  const sourceDir = dirname(sourcePath);
  const targetPath = normalizeRelativePath(relative ? sourceDir : "", content);
  if (!targetPath) return null;
  return { start, end, query: targetPath.replace(/\.(?:js|jsx|mjs|cjs)$/, "") || targetPath, targetPath, sourceDir };
}

function scriptImportReference(
  importPath: string,
  start: number,
  end: number,
  sourcePath: string,
): FileReference | null {
  if (!importPath.startsWith(".")) return null;
  return pathReference(importPath, start, end, sourcePath);
}

function identifierAt(line: string, offset: number): { start: number; end: number; text: string } | null {
  let start = offset;
  let end = offset;
  while (start > 0 && IDENT_CHAR.test(line[start - 1])) start -= 1;
  while (end < line.length && IDENT_CHAR.test(line[end])) end += 1;
  return end > start ? { start, end, text: line.slice(start, end) } : null;
}

function buildJavaReference(
  name: string,
  javaPackage: string | undefined,
  span: { start: number; end: number },
  sourcePath: string,
  member?: string,
): FileReference {
  const exts = JVM_EXTS[extname(sourcePath)] ?? ["java"];
  const sourceDir = dirname(sourcePath);
  const base = { start: span.start, end: span.end, typeName: name, exts, sourceDir, ...(member ? { member } : {}) };
  if (javaPackage) {
    const targetPath = `${javaPackage}/${name}`;
    const jdkPath = /^javax?\//.test(`${javaPackage}/`) ? `jdk:/${targetPath}.java` : undefined;
    return { ...base, query: targetPath, targetPath, suffix: true, ...(jdkPath ? { jdkPath } : {}) };
  }
  return { ...base, query: name };
}

function isJavaTypeName(name: string): boolean {
  return TYPE_NAME.test(name) && !CONSTANT_NAME.test(name) && name.length >= 2;
}

function javaReference(
  line: string,
  id: { start: number; end: number; text: string },
  sourcePath: string,
  lines: readonly string[],
): FileReference | null {
  const name = id.text;
  const importMatch = JAVA_IMPORT.exec(line);
  if (importMatch) {
    const segments = importMatch[2].split(".");
    const index = segments.indexOf(name);
    if (index < 0) return null;
    if (importMatch[1] && CONSTANT_NAME.test(name)) {
      const owner = segments[index - 1];
      if (index < 2 || !owner || !isJavaTypeName(owner)) return null;
      return buildJavaReference(owner, segments.slice(0, index - 1).join("/"), id, sourcePath, name);
    }
    if (!isJavaTypeName(name)) return null;
    return buildJavaReference(name, segments.slice(0, index).join("/"), id, sourcePath);
  }
  const imports = importIndex(lines);
  if (CONSTANT_NAME.test(name)) {
    const qualifier = /([A-Za-z_$][\w$]*)\s*\.\s*$/.exec(line.slice(0, id.start));
    if (qualifier && isJavaTypeName(qualifier[1])) {
      return buildJavaReference(qualifier[1], imports.get(qualifier[1])?.javaPackage, id, sourcePath, name);
    }
    const staticOwner = imports.get(name)?.staticOwner;
    if (!qualifier && staticOwner) {
      return buildJavaReference(staticOwner.type, staticOwner.pkg || undefined, id, sourcePath, name);
    }
    return null;
  }
  if (!isJavaTypeName(name)) return null;
  return buildJavaReference(name, imports.get(name)?.javaPackage, id, sourcePath);
}

export function referenceAt(
  line: string,
  offset: number,
  sourcePath: string,
  lines: readonly string[],
): FileReference | null {
  if (offset < 0 || offset > line.length || line.length > 2000) return null;
  const quoted = quotedSpanAt(line, offset);
  if (quoted) {
    return pathReference(line.slice(quoted.start, quoted.end), quoted.start, quoted.end, sourcePath);
  }
  const id = identifierAt(line, offset) ?? (offset > 0 ? identifierAt(line, offset - 1) : null);
  if (!id) return null;
  const ext = extname(sourcePath);
  if (ext in JVM_EXTS) return javaReference(line, id, sourcePath, lines);
  if (SCRIPT_SOURCE_EXT.test(sourcePath)) {
    const importPath = importIndex(lines).get(id.text)?.scriptPath;
    if (importPath) return scriptImportReference(importPath, id.start, id.end, sourcePath);
  }
  return null;
}

function commonPrefixLength(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  let count = 0;
  while (count < left.length && count < right.length && left[count] === right[count]) count += 1;
  return count;
}

function scriptCandidates(targetPath: string): string[] {
  const candidates = [targetPath];
  const jsToTs = /^(.*)\.(js|jsx|mjs|cjs)$/.exec(targetPath);
  if (jsToTs) {
    const stem = jsToTs[1];
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const ext of SCRIPT_EXTS) candidates.push(`${targetPath}.${ext}`);
  for (const ext of SCRIPT_EXTS) candidates.push(`${targetPath}/index.${ext}`);
  return candidates;
}

export function matchingFiles(ref: FileReference, entries: WorkspaceFileEntry[]): WorkspaceFileEntry[] {
  const files = entries.filter((entry) => !entry.isDir);
  if (ref.typeName) {
    const exts = ref.exts ?? ["java"];
    const suffix = ref.targetPath;
    const matched = files.filter((entry) => {
      const ext = extname(entry.path);
      if (stripExt(entry.name) !== ref.typeName || !exts.includes(ext)) return false;
      if (!ref.suffix || !suffix) return true;
      const withoutExt = entry.path.slice(0, entry.path.length - ext.length - 1);
      return withoutExt === suffix || withoutExt.endsWith(`/${suffix}`);
    });
    const preferredExt = matched.filter((entry) => extname(entry.path) === exts[0]);
    const pool = preferredExt.length > 0 ? preferredExt : matched;
    if (!ref.suffix) {
      const sameDir = pool.filter((entry) => dirname(entry.path) === ref.sourceDir);
      if (sameDir.length > 0) return sameDir;
    }
    const sourceDir = ref.sourceDir ?? "";
    return [...pool].sort(
      (a, b) => commonPrefixLength(dirname(b.path), sourceDir) - commonPrefixLength(dirname(a.path), sourceDir),
    );
  }
  if (ref.targetPath) {
    const byPath = new Map(files.map((entry) => [entry.path, entry]));
    for (const candidate of scriptCandidates(ref.targetPath)) {
      const hit = byPath.get(candidate);
      if (hit) return [hit];
    }
  }
  return [];
}

export interface FindMatches {
  count: number;
  lines: Int32Array;
  columns: Int32Array;
  length: number;
}

function foldCase(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let out = "";
  for (const ch of text) {
    const folded = ch.toLowerCase();
    out += folded.length === ch.length ? folded : ch;
  }
  return out;
}

const EMPTY_MATCHES: FindMatches = {
  count: 0,
  lines: new Int32Array(0),
  columns: new Int32Array(0),
  length: 0,
};

export function findMatches(lines: readonly string[], query: string): FindMatches {
  if (!query) return EMPTY_MATCHES;
  const needle = foldCase(query);
  const lineIndexes: number[] = [];
  const columns: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const haystack = foldCase(lines[index]);
    let from = haystack.indexOf(needle);
    while (from !== -1) {
      lineIndexes.push(index);
      columns.push(from);
      from = haystack.indexOf(needle, from + needle.length);
    }
  }
  return {
    count: lineIndexes.length,
    lines: Int32Array.from(lineIndexes),
    columns: Int32Array.from(columns),
    length: needle.length,
  };
}

export function textRangeInElement(root: Element, start: number, end: number): Range | null {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let position = 0;
  let startSet = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.nodeValue?.length ?? 0;
    if (!startSet && start < position + length) {
      range.setStart(node, start - position);
      startSet = true;
    }
    if (startSet && end <= position + length) {
      range.setEnd(node, end - position);
      return range;
    }
    position += length;
  }
  return null;
}

type HighlightRegistry = {
  set(name: string, value: unknown): void;
  delete(name: string): void;
};

function highlightRegistry(): HighlightRegistry | null {
  if (typeof CSS === "undefined") return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
  const Ctor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return registry && Ctor ? registry : null;
}

export function paintHighlight(name: string, ranges: Range[]): void {
  const registry = highlightRegistry();
  if (!registry) return;
  if (ranges.length === 0) {
    registry.delete(name);
    return;
  }
  const Ctor = (globalThis as unknown as { Highlight: new (...ranges: Range[]) => unknown }).Highlight;
  registry.set(name, new Ctor(...ranges));
}

export function clearHighlight(name: string): void {
  highlightRegistry()?.delete(name);
}

export function caretOffsetAt(x: number, y: number, doc: Document = document): { node: Node; offset: number } | null {
  const withPosition = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (withPosition.caretPositionFromPoint) {
    const pos = withPosition.caretPositionFromPoint(x, y);
    return pos ? { node: pos.offsetNode, offset: pos.offset } : null;
  }
  const range = withPosition.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

export function plainOffsetInElement(root: Element, node: Node, offset: number): number | null {
  if (!root.contains(node)) return null;
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  try {
    range.setEnd(node, offset);
  } catch {
    return null;
  }
  return range.toString().length;
}

function maskJavaSource(text: string): string {
  const out: string[] = [];
  const blank = (ch: string) => (ch === "\n" ? "\n" : " ");
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
    } else if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out.push(blank(text[i]));
        i += 1;
      }
      if (i < text.length) {
        out.push("  ");
        i += 2;
      }
    } else if (ch === '"' && next === '"' && text[i + 2] === '"') {
      out.push("   ");
      i += 3;
      while (i < text.length && !(text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"')) {
        if (text[i] === "\\" && i + 1 < text.length) {
          out.push(" ", blank(text[i + 1]));
          i += 2;
        } else {
          out.push(blank(text[i]));
          i += 1;
        }
      }
      if (i < text.length) {
        out.push("   ");
        i += 3;
      }
    } else if (ch === '"' || ch === "'") {
      out.push(" ");
      i += 1;
      while (i < text.length && text[i] !== ch && text[i] !== "\n") {
        if (text[i] === "\\" && i + 1 < text.length) {
          out.push(" ", blank(text[i + 1]));
          i += 2;
        } else {
          out.push(" ");
          i += 1;
        }
      }
      if (i < text.length && text[i] === ch) {
        out.push(" ");
        i += 1;
      }
    } else {
      out.push(ch);
      i += 1;
    }
  }
  return out.join("");
}

function lineOfIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

export function javaDeclarationLine(text: string, typeName: string, member?: string): number | undefined {
  const masked = maskJavaSource(text);
  const escaped = typeName.replace(/\$/g, "\\$");
  const declaration = new RegExp(`(^|[^\\w$.@])(class|interface|enum|record|@interface)\\s+${escaped}(?![\\w$])`, "g");
  let typeIndex = -1;
  let kind = "";
  for (let match = declaration.exec(masked); match; match = declaration.exec(masked)) {
    typeIndex = match.index + match[1].length;
    kind = match[2];
    break;
  }
  if (typeIndex < 0) return undefined;
  if (!member) return lineOfIndex(masked, typeIndex);

  const open = masked.indexOf("{", typeIndex);
  if (open < 0) return lineOfIndex(masked, typeIndex);
  const memberPattern = new RegExp(`(^|[^\\w$.])${member.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
  memberPattern.lastIndex = open;
  let depth = 0;
  let scanned = open;
  for (let match = memberPattern.exec(masked); match; match = memberPattern.exec(masked)) {
    const index = match.index + match[1].length;
    for (; scanned < index; scanned += 1) {
      const ch = masked[scanned];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      if (depth === 0) break;
    }
    if (depth === 0) break;
    if (depth !== 1) continue;
    let prev = index - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev -= 1;
    let nextAt = index + member.length;
    while (nextAt < masked.length && /\s/.test(masked[nextAt])) nextAt += 1;
    const next = masked[nextAt] ?? "";
    if (kind === "enum" && (masked[prev] === "{" || masked[prev] === ",") && /[,;({}]/.test(next)) {
      return lineOfIndex(masked, index);
    }
    if (prev >= 0 && /[\w>\]]/.test(masked[prev]) && /[=;,]/.test(next) && !(next === "=" && masked[nextAt + 1] === "=")) {
      let start = prev;
      while (start > 0 && /[\w$]/.test(masked[start - 1])) start -= 1;
      const token = masked.slice(start, prev + 1);
      if (!/^(return|new|else|case|throw|yield|assert)$/.test(token)) return lineOfIndex(masked, index);
    }
  }
  return lineOfIndex(masked, typeIndex);
}

interface JavaLookup {
  expires: number;
  promise: Promise<WorkspaceFileEntry[]>;
}

const JAVA_LOOKUP_TTL_MS = 30_000;
const JAVA_LOOKUP_MAX_KEYS = 64;
const JAVA_LOOKUP_MAX_CANDIDATES = 20;
const javaLookups = new Map<string, JavaLookup>();

export function clearJavaLookups(): void {
  javaLookups.clear();
}

export function lookupJavaFiles(
  cwd: string,
  query: string,
  load: () => Promise<WorkspaceFileEntry[]>,
): Promise<WorkspaceFileEntry[]> {
  const key = JSON.stringify([cwd, query]);
  const now = Date.now();
  const cached = javaLookups.get(key);
  if (cached && cached.expires > now) return cached.promise;
  const promise = load();
  const entry: JavaLookup = { expires: now + JAVA_LOOKUP_TTL_MS, promise };
  javaLookups.delete(key);
  javaLookups.set(key, entry);
  while (javaLookups.size > JAVA_LOOKUP_MAX_KEYS) {
    const oldest = javaLookups.keys().next().value;
    if (oldest === undefined) break;
    javaLookups.delete(oldest);
  }
  promise.then(
    (entries) => {
      if (entries.length === 0 || entries.length > JAVA_LOOKUP_MAX_CANDIDATES) {
        if (javaLookups.get(key) === entry) javaLookups.delete(key);
      }
    },
    () => {
      if (javaLookups.get(key) === entry) javaLookups.delete(key);
    },
  );
  return promise;
}
