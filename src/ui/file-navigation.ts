import type {
  ExternalDependencyEcosystem,
  ExternalDependencyQuery,
  ResolvedExternalDependency,
  WorkspaceFileEntry,
} from "../bridge/types";

export type { ExternalDependencyEcosystem, ExternalDependencyQuery, ResolvedExternalDependency };

export interface ExternalDependencyRef {
  ecosystem: ExternalDependencyEcosystem;
  specifier: string;
  symbol?: string;
  extraPackages?: string[];
}

export interface FileReference {
  start: number;
  end: number;
  query: string;
  targetPath?: string;
  typeName?: string;
  member?: string;
  /** Method navigation kind: call site jumps to declaration; declaration finds usages. */
  methodKind?: "declaration" | "call";
  /** Enclosing or receiver type name used to scope/rank symbol lookups. */
  ownerType?: string;
  /** 1-based line inside the current file when target resolves locally. */
  sameFileLine?: number;
  jdkPath?: string;
  /** External dependency lookup metadata used when workspace search finds no match (or directly for external crates/packages). */
  externalDep?: ExternalDependencyRef;
  suffix?: boolean;
  exts?: readonly string[];
  sourceDir?: string;
}

const SCRIPT_EXTS = ["ts", "tsx", "d.ts", "js", "jsx", "mjs", "cjs", "mts", "cts", "json", "vue", "svelte", "css", "scss"];
const JVM_EXTS: Record<string, readonly string[]> = {
  java: ["java", "kt"],
  class: ["java", "kt"],
  kt: ["kt", "java"],
  kts: ["kt", "java"],
  scala: ["scala", "java"],
  groovy: ["groovy", "java"],
};
const SCRIPT_SOURCE_EXT = /\.(?:[mc]?[jt]sx?|vue|svelte)$/i;
const PYTHON_EXTS = new Set(["py", "pyi"]);
const TYPE_NAME = /^[A-Z][A-Za-z0-9_]*$/;
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const JAVA_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PATH_WITH_EXT = /^[\w@.+-]+(?:\/[\w@.+-]+)+\.[A-Za-z0-9]+$/;
const BARE_NPM_SPECIFIER = /^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9][a-z0-9._-]*)(?:\/[A-Za-z0-9_.@+-]+)*$/;
const JAVA_KEYWORDS = new Set([
  "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class",
  "const", "continue", "default", "do", "double", "else", "enum", "extends", "false",
  "final", "finally", "float", "for", "goto", "if", "implements", "import", "instanceof",
  "int", "interface", "long", "native", "new", "null", "package", "private", "protected",
  "public", "record", "return", "sealed", "short", "static", "strictfp", "super", "switch",
  "synchronized", "this", "throw", "throws", "transient", "true", "try", "var", "void",
  "volatile", "while", "yield", "fun", "val", "object", "when",
]);
const JAVA_NON_DECL_PREV_WORDS = new Set([
  "return", "new", "else", "case", "throw", "yield", "assert", "instanceof",
  "extends", "implements", "throws", "if", "for", "while", "switch", "catch", "synchronized",
]);
const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
  "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
  "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super",
  "trait", "true", "type", "unsafe", "use", "where", "while", "macro_rules",
]);
const PYTHON_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class",
  "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global",
  "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise",
  "return", "try", "while", "with", "yield",
]);
const GO_KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
  "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
  "return", "select", "struct", "switch", "type", "var", "nil", "true", "false", "iota",
]);

function dirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

function extname(path: string): string {
  const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("!"));
  const name = path.slice(sep + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function stripExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}

export function normalizeRelativePath(baseDir: string, raw: string): string | null {
  const external = baseDir.startsWith("external:/");
  const base = external ? baseDir.slice("external:".length) : baseDir;
  const segments = raw.startsWith("/") ? [] : base.split("/").filter(Boolean);
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? `${external ? "external:/" : ""}${segments.join("/")}` : null;
}

type NavLanguage = "jvm" | "script" | "rust" | "python" | "go" | "other";

function navLanguageForPath(sourcePath: string): NavLanguage {
  const ext = extname(sourcePath);
  if (ext in JVM_EXTS) return "jvm";
  if (SCRIPT_SOURCE_EXT.test(sourcePath)) return "script";
  if (ext === "rs") return "rust";
  if (PYTHON_EXTS.has(ext)) return "python";
  if (ext === "go") return "go";
  return "other";
}

interface ImportEntry {
  scriptPath?: string;
  scriptSymbol?: string;
  javaPackage?: string;
  staticOwner?: { type: string; pkg: string };
  rust?: { segments: string[]; isLocal: boolean };
  python?: { module: string; symbol?: string; isRelative: boolean };
  go?: { importPath: string };
}

interface ImportIndex {
  entries: Map<string, ImportEntry>;
  javaPackageHeader?: string;
  javaWildcards: string[];
  pythonModules: Set<string>;
  goImportLines: Set<number>;
}

const MAX_IMPORT_INDEX_CACHE = 8;
const importIndexCache = new Map<readonly string[], ImportIndex>();

const SCRIPT_IMPORT = /\bimport\s+(?:type\s+)?([^'";]*?)\s+from\s*(['"])([^'"]+)\2/;
const SCRIPT_REQUIRE = /\b(?:const|let|var)\s+([^=;]+?)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/;
const JAVA_PACKAGE = /^\s*package\s+([\w.]+)\s*;?(?:\s*\/\/.*)?$/;
const JAVA_IMPORT = /^\s*import\s+(static\s+)?([\w.]+)(\.\*)?\s*;?(?:\s*\/\/.*)?$/;
const GO_SINGLE_IMPORT = /^\s*import\s+(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/;
const GO_GROUP_IMPORT_START = /^\s*import\s*\(/;
const GO_GROUP_IMPORT_ITEM = /^\s*(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/;

function isBareNpmSpecifier(spec: string): boolean {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.includes("..")) return false;
  return BARE_NPM_SPECIFIER.test(spec);
}

function parseScriptBindings(clause: string, scriptPath: string, entries: Map<string, ImportEntry>): void {
  let rest = clause.trim();
  if (!rest) return;
  // Extract named `{ a, b as c, type d }` blocks first
  const braceRe = /\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = braceRe.exec(rest)) !== null) {
    for (const part of m[1].split(",")) {
      const item = part.trim().replace(/^type\s+/, "");
      if (!item) continue;
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(item);
      if (asMatch) {
        if (!entries.has(asMatch[2])) {
          entries.set(asMatch[2], { scriptPath, scriptSymbol: asMatch[1] });
        }
      } else if (/^[A-Za-z_$][\w$]*$/.test(item)) {
        if (!entries.has(item)) {
          entries.set(item, { scriptPath, scriptSymbol: item });
        }
      }
    }
  }
  rest = rest.replace(braceRe, " ");
  // Namespace `* as ns`
  const nsMatch = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(rest);
  if (nsMatch) {
    if (!entries.has(nsMatch[1])) entries.set(nsMatch[1], { scriptPath });
    rest = rest.replace(nsMatch[0], " ");
  }
  // Default import identifier
  for (const match of rest.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const id = match[0];
    if (id === "as" || id === "type" || id === "from") continue;
    if (!entries.has(id)) entries.set(id, { scriptPath, scriptSymbol: id });
  }
}

function parseRequireBindings(lhs: string, scriptPath: string, entries: Map<string, ImportEntry>): void {
  const trimmed = lhs.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    for (const part of trimmed.slice(1, -1).split(",")) {
      const item = part.trim();
      if (!item) continue;
      const colonMatch = /^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)/.exec(item);
      if (colonMatch) {
        if (!entries.has(colonMatch[2])) entries.set(colonMatch[2], { scriptPath, scriptSymbol: colonMatch[1] });
      } else {
        const plain = /^([A-Za-z_$][\w$]*)/.exec(item);
        if (plain && !entries.has(plain[1])) entries.set(plain[1], { scriptPath, scriptSymbol: plain[1] });
      }
    }
  } else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
    if (!entries.has(trimmed)) entries.set(trimmed, { scriptPath });
  }
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function expandRustUseTree(
  prefix: string[],
  tree: string,
  out: Array<{ alias: string; segments: string[] }>,
): void {
  const cleaned = tree.trim();
  if (!cleaned) return;
  for (const rawPart of splitTopLevelCommas(cleaned)) {
    let part = rawPart.trim();
    if (!part) continue;
    if (prefix.length === 0 && part.startsWith("::")) part = part.slice(2).trim();
    const openBrace = part.indexOf("{");
    if (openBrace >= 0) {
      const closeBrace = part.lastIndexOf("}");
      if (closeBrace <= openBrace) continue;
      const head = part
        .slice(0, openBrace)
        .trim()
        .replace(/::$/, "")
        .split("::")
        .map((s) => s.trim())
        .filter(Boolean);
      const inner = part.slice(openBrace + 1, closeBrace);
      expandRustUseTree([...prefix, ...head], inner, out);
      continue;
    }
    const asMatch = /^(.*?)\s+as\s+([A-Za-z_]\w*)$/.exec(part);
    const pathPart = (asMatch ? asMatch[1] : part).trim();
    const segs = pathPart
      .split("::")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segs.length === 0) continue;
    const last = segs[segs.length - 1];
    if (last === "*") continue;
    let full = [...prefix, ...segs];
    if (last === "self") full = full.slice(0, -1);
    if (full.length === 0) continue;
    const alias = asMatch ? asMatch[2] : full[full.length - 1];
    if (!alias || alias === "_") continue;
    out.push({ alias, segments: full });
  }
}

function stripLineComment(line: string, marker: "//" | "#"): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (marker === "#" && ch === "#") {
      return line.slice(0, i);
    } else if (marker === "//" && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

function defaultGoPackageAlias(importPath: string): string {
  const parts = importPath.split("/").filter(Boolean);
  if (parts.length === 0) return "";
  let last = parts[parts.length - 1];
  if (/^v\d+$/.test(last) && parts.length >= 2) {
    last = parts[parts.length - 2];
  }
  return last;
}

function importIndex(lines: readonly string[], lang: NavLanguage = "other"): ImportIndex {
  const cached = importIndexCache.get(lines);
  if (cached) {
    importIndexCache.delete(lines);
    importIndexCache.set(lines, cached);
    return cached;
  }

  const entries = new Map<string, ImportEntry>();
  let javaPackageHeader: string | undefined;
  const javaWildcards: string[] = [];
  const pythonModules = new Set<string>();
  const goImportLines = new Set<number>();

  if (lang === "jvm" || lang === "other") {
    for (const line of lines) {
      if (line.length > 600) continue;
      if (!javaPackageHeader) {
        const pkg = JAVA_PACKAGE.exec(line);
        if (pkg) {
          javaPackageHeader = pkg[1].replace(/\./g, "/");
          continue;
        }
      }
      const java = JAVA_IMPORT.exec(line);
      if (java) {
        if (java[3]) {
          const wildcardPkg = java[2].replace(/\./g, "/");
          if (!javaWildcards.includes(wildcardPkg)) javaWildcards.push(wildcardPkg);
          continue;
        }
        const segments = java[2].split(".");
        const name = segments[segments.length - 1];
        if (java[1]) {
          const owner = segments[segments.length - 2];
          if (owner && TYPE_NAME.test(owner) && JAVA_IDENT.test(name) && !entries.has(name)) {
            entries.set(name, { staticOwner: { type: owner, pkg: segments.slice(0, -2).join("/") } });
          }
        } else if (TYPE_NAME.test(name) && !entries.has(name)) {
          entries.set(name, { javaPackage: segments.slice(0, -1).join("/") });
        }
      }
    }
  }

  if (lang === "script" || lang === "other") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 600) continue;
      const script = SCRIPT_IMPORT.exec(line);
      if (script) {
        parseScriptBindings(script[1], script[3], entries);
        continue;
      }
      // Multi-line `import { ... } from "..."`
      if (/^\s*import\s+(?:type\s+)?[^{'"\n]*\{/.test(line) && !/\bfrom\s*['"]/.test(line)) {
        let combined = line;
        const limit = Math.min(lines.length, i + 40);
        for (let j = i + 1; j < limit; j += 1) {
          combined += " " + lines[j];
          const multi = SCRIPT_IMPORT.exec(combined);
          if (multi) {
            parseScriptBindings(multi[1], multi[3], entries);
            i = j;
            break;
          }
          if (lines[j].includes(";")) break;
        }
        continue;
      }
      const req = SCRIPT_REQUIRE.exec(line);
      if (req) {
        parseRequireBindings(req[1], req[3], entries);
      }
    }
  }

  if (lang === "rust") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 600) continue;
      if (!/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/.test(line)) continue;
      let combined = stripLineComment(line, "//");
      let j = i;
      const limit = Math.min(lines.length, i + 40);
      while (!combined.includes(";") && j + 1 < limit) {
        j += 1;
        combined += " " + stripLineComment(lines[j], "//");
      }
      const semi = combined.indexOf(";");
      if (semi < 0) continue;
      const body = combined.slice(0, semi).replace(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/, "");
      const expanded: Array<{ alias: string; segments: string[] }> = [];
      expandRustUseTree([], body, expanded);
      for (const item of expanded) {
        if (!entries.has(item.alias)) {
          const root = item.segments[0];
          const isLocal = root === "crate" || root === "super" || root === "self";
          entries.set(item.alias, { rust: { segments: item.segments, isLocal } });
        }
      }
      i = j;
    }
  }

  if (lang === "python") {
    let inTriple: '"""' | "'''" | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      if (rawLine.length > 600) continue;
      const trimmedCheck = rawLine.trim();
      if (inTriple) {
        if (rawLine.includes(inTriple)) inTriple = null;
        continue;
      }
      if (trimmedCheck.startsWith('"""') || trimmedCheck.startsWith("'''")) {
        const delim = trimmedCheck.startsWith('"""') ? '"""' : "'''";
        if (trimmedCheck.indexOf(delim, 3) < 0) inTriple = delim;
        continue;
      }

      const line = stripLineComment(rawLine, "#");
      const fromMatch = /^\s*from\s+(\.*[\w.]*)\s+import\s+(.*)$/.exec(line);
      if (fromMatch) {
        const mod = fromMatch[1];
        let rest = fromMatch[2].trim();
        let j = i;
        if (rest.startsWith("(") && !rest.includes(")")) {
          const limit = Math.min(lines.length, i + 40);
          while (!rest.includes(")") && j + 1 < limit) {
            j += 1;
            rest += " " + stripLineComment(lines[j], "#").trim();
          }
        }
        rest = rest.replace(/^\(/, "").replace(/\)\s*$/, "");
        const isRelative = mod.startsWith(".");
        for (const rawItem of rest.split(",")) {
          const item = rawItem.trim();
          if (!item || item === "*") continue;
          const asMatch = /^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/.exec(item);
          const sym = asMatch ? asMatch[1] : item;
          const alias = asMatch ? asMatch[2] : item;
          if (!/^[A-Za-z_]\w*$/.test(sym) || !/^[A-Za-z_]\w*$/.test(alias)) continue;
          if (!entries.has(alias)) {
            entries.set(alias, { python: { module: mod, symbol: sym, isRelative } });
          }
        }
        i = j;
        continue;
      }

      const impMatch = /^\s*import\s+(.+)$/.exec(line);
      if (impMatch) {
        for (const rawItem of impMatch[1].split(",")) {
          const item = rawItem.trim();
          if (!item) continue;
          const asMatch = /^([\w.]+)\s+as\s+([A-Za-z_]\w*)$/.exec(item);
          if (asMatch) {
            const mod = asMatch[1];
            const alias = asMatch[2];
            pythonModules.add(mod);
            if (!entries.has(alias)) {
              entries.set(alias, { python: { module: mod, isRelative: false } });
            }
          } else if (/^[\w.]+$/.test(item)) {
            pythonModules.add(item);
            const parts = item.split(".");
            const top = parts[0];
            if (!entries.has(top)) {
              entries.set(top, { python: { module: top, isRelative: false } });
            }
          }
        }
      }
    }
  }

  if (lang === "go") {
    let inGroup = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = stripLineComment(lines[i], "//");
      if (line.length > 600) continue;
      if (inGroup) {
        if (/^\s*\)/.test(line)) {
          inGroup = false;
          continue;
        }
        const item = GO_GROUP_IMPORT_ITEM.exec(line);
        if (item) {
          goImportLines.add(i);
          const alias = item[1] ?? defaultGoPackageAlias(item[2]);
          if (alias && alias !== "_" && alias !== "." && !entries.has(alias)) {
            entries.set(alias, { go: { importPath: item[2] } });
          }
        }
        continue;
      }
      if (GO_GROUP_IMPORT_START.test(line)) {
        goImportLines.add(i);
        // Handle single-line `import ( "fmt" )`
        const inline = GO_GROUP_IMPORT_ITEM.exec(line.slice(line.indexOf("(") + 1));
        if (inline) {
          const alias = inline[1] ?? defaultGoPackageAlias(inline[2]);
          if (alias && alias !== "_" && alias !== "." && !entries.has(alias)) {
            entries.set(alias, { go: { importPath: inline[2] } });
          }
        }
        if (!line.includes(")")) inGroup = true;
        continue;
      }
      const single = GO_SINGLE_IMPORT.exec(line);
      if (single) {
        goImportLines.add(i);
        const alias = single[1] ?? defaultGoPackageAlias(single[2]);
        if (alias && alias !== "_" && alias !== "." && !entries.has(alias)) {
          entries.set(alias, { go: { importPath: single[2] } });
        }
      }
    }
  }

  const index: ImportIndex = { entries, javaPackageHeader, javaWildcards, pythonModules, goImportLines };
  importIndexCache.set(lines, index);
  while (importIndexCache.size > MAX_IMPORT_INDEX_CACHE) {
    const oldest = importIndexCache.keys().next().value;
    if (oldest === undefined) break;
    importIndexCache.delete(oldest);
  }
  return index;
}

function isRustCharLiteralAt(line: string, quotePos: number): number {
  // Returns index after closing quote if line[quotePos] starts a valid Rust char literal, else -1.
  if (line[quotePos] !== "'") return -1;
  const next = line[quotePos + 1];
  if (!next || next === "'") return -1;
  if (next === "\\") {
    let j = quotePos + 2;
    while (j < line.length && j <= quotePos + 12 && line[j] !== "'") j += 1;
    return j < line.length && line[j] === "'" ? j + 1 : -1;
  }
  return line[quotePos + 2] === "'" ? quotePos + 3 : -1;
}

function isCodeSpanInCLikeLine(
  line: string,
  start: number,
  end: number,
  opts?: { rustLifetimes?: boolean; backtickStrings?: boolean },
): boolean {
  let i = 0;
  const len = line.length;
  while (i < len && i < end) {
    const ch = line[i];
    if (ch === "/" && line[i + 1] === "/") {
      return start < i;
    }
    if (ch === "/" && line[i + 1] === "*") {
      const commentStart = i;
      let j = i + 2;
      while (j < len && !(line[j] === "*" && line[j + 1] === "/")) j += 1;
      const commentEnd = j < len ? j + 2 : len;
      if (start < commentEnd && end > commentStart) return false;
      i = commentEnd;
      continue;
    }
    if (opts?.rustLifetimes && (ch === "r" || (ch === "b" && line[i + 1] === "r"))) {
      let k = ch === "b" ? i + 2 : i + 1;
      let hashes = 0;
      while (k < len && line[k] === "#") {
        hashes += 1;
        k += 1;
      }
      if (k < len && line[k] === '"' && (i === 0 || !IDENT_CHAR.test(line[i - 1]))) {
        const strStart = i;
        const closeDelim = '"' + "#".repeat(hashes);
        const closeIdx = line.indexOf(closeDelim, k + 1);
        const strEnd = closeIdx >= 0 ? closeIdx + closeDelim.length : len;
        if (start < strEnd && end > strStart) return false;
        i = strEnd;
        continue;
      }
    }
    if (ch === '"') {
      const strStart = i;
      let j = i + 1;
      while (j < len && line[j] !== '"') j += line[j] === "\\" ? 2 : 1;
      const strEnd = j < len ? j + 1 : len;
      if (start < strEnd && end > strStart) return false;
      i = strEnd;
      continue;
    }
    if (ch === "'") {
      if (opts?.rustLifetimes) {
        const charEnd = isRustCharLiteralAt(line, i);
        if (charEnd > 0) {
          if (start < charEnd && end > i) return false;
          i = charEnd;
          continue;
        }
        i += 1;
        continue;
      }
      const strStart = i;
      let j = i + 1;
      while (j < len && line[j] !== "'") j += line[j] === "\\" ? 2 : 1;
      const strEnd = j < len ? j + 1 : len;
      if (start < strEnd && end > strStart) return false;
      i = strEnd;
      continue;
    }
    if (opts?.backtickStrings && ch === "`") {
      const strStart = i;
      const closeIdx = line.indexOf("`", i + 1);
      const strEnd = closeIdx >= 0 ? closeIdx + 1 : len;
      if (start < strEnd && end > strStart) return false;
      i = strEnd;
      continue;
    }
    i += 1;
  }
  return true;
}

function isCodeSpanInPythonLine(line: string, start: number, end: number): boolean {
  let i = 0;
  const len = line.length;
  while (i < len && i < end) {
    const ch = line[i];
    if (ch === "#") return start < i;
    if (ch === '"' || ch === "'") {
      const strStart = i;
      const triple = line[i + 1] === ch && line[i + 2] === ch;
      if (triple) {
        const delim = ch + ch + ch;
        let j = i + 3;
        while (j < len) {
          if (line[j] === "\\") {
            j += 2;
            continue;
          }
          if (line.startsWith(delim, j)) {
            j += 3;
            break;
          }
          j += 1;
        }
        if (start < j && end > strStart) return false;
        i = j;
        continue;
      }
      let j = i + 1;
      while (j < len && line[j] !== ch) j += line[j] === "\\" ? 2 : 1;
      const strEnd = j < len ? j + 1 : len;
      if (start < strEnd && end > strStart) return false;
      i = strEnd;
      continue;
    }
    i += 1;
  }
  return true;
}

function quotedSpanAt(
  line: string,
  offset: number,
  lang: NavLanguage = "other",
): { start: number; end: number; quote: string } | null {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (lang === "python" && ch === "#") return null;
    if (lang !== "python" && ch === "/" && line[i + 1] === "/") return null;
    if (lang !== "python" && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    if (lang === "rust" && ch === "'") {
      const charEnd = isRustCharLiteralAt(line, i);
      i = charEnd > 0 ? charEnd : i + 1;
      continue;
    }
    if (lang === "go" && ch === "'") {
      let j = i + 1;
      while (j < line.length && line[j] !== "'") j += line[j] === "\\" ? 2 : 1;
      i = j < line.length ? j + 1 : line.length;
      continue;
    }
    if (ch === '"' || ch === "'" || (ch === "`" && lang !== "python" && lang !== "rust")) {
      let j = i + 1;
      const allowEscape = !(lang === "go" && ch === "`");
      while (j < line.length && line[j] !== ch) j += allowEscape && line[j] === "\\" ? 2 : 1;
      if (j >= line.length) return null;
      if (offset > i && offset <= j) return { start: i + 1, end: j, quote: ch };
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return null;
}

function isScriptModuleSpecifierContext(line: string, start: number, end: number): boolean {
  const before = line.slice(0, Math.max(0, start - 1));
  const after = line.slice(Math.min(line.length, end + 1));
  if (/\bfrom\s*$/.test(before)) return true;
  if (/^\s*import\s+$/.test(before)) return true;
  if (/\b(?:require|import)\s*\(\s*$/.test(before) && /^\s*\)/.test(after)) return true;
  return false;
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
  symbol?: string,
): FileReference | null {
  if (importPath.startsWith(".")) {
    const ref = pathReference(importPath, start, end, sourcePath);
    if (!ref) return null;
    return symbol ? { ...ref, member: symbol } : ref;
  }
  if (isBareNpmSpecifier(importPath)) {
    return {
      start,
      end,
      query: importPath,
      sourceDir: dirname(sourcePath),
      externalDep: {
        ecosystem: "node",
        specifier: importPath,
        ...(symbol ? { symbol } : {}),
      },
    };
  }
  return null;
}

function identifierAt(line: string, offset: number): { start: number; end: number; text: string } | null {
  let start = offset;
  let end = offset;
  while (start > 0 && IDENT_CHAR.test(line[start - 1])) start -= 1;
  while (end < line.length && IDENT_CHAR.test(line[end])) end += 1;
  return end > start ? { start, end, text: line.slice(start, end) } : null;
}

export interface ReferenceAtOptions {
  /** Fast O(1) mode for pointer hover: checks navigability and span without full-file type inference or declaration scans. */
  hoverOnly?: boolean;
}

interface TypeDeclInfo {
  name: string;
  kind: string;
  line: number;
  declOffset: number;
  openBrace: number;
  closeBrace: number;
}

interface JavaTypeIndex {
  types: TypeDeclInfo[];
  typeByName: Map<string, TypeDeclInfo>;
}

interface MaskedJavaDoc {
  masked: string;
  lineStarts: Int32Array;
  typeIndex?: JavaTypeIndex;
}

const MAX_MASKED_JAVA_CACHE = 2;
const maskedJavaCache = new Map<readonly string[], MaskedJavaDoc>();

function buildLineStarts(text: string): Int32Array {
  const starts: number[] = [0];
  let pos = 0;
  while (true) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) break;
    starts.push(nl + 1);
    pos = nl + 1;
  }
  return Int32Array.from(starts);
}

function lineOfIndexWithStarts(lineStarts: Int32Array, index: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, lo);
}

function getMaskedJavaDoc(lines: readonly string[]): MaskedJavaDoc {
  const cached = maskedJavaCache.get(lines);
  if (cached) {
    maskedJavaCache.delete(lines);
    maskedJavaCache.set(lines, cached);
    return cached;
  }
  const masked = maskJavaSource(lines.join("\n"));
  const lineStarts = new Int32Array(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i += 1) {
    lineStarts[i] = pos;
    pos += lines[i].length + 1;
  }
  const doc: MaskedJavaDoc = { masked, lineStarts };
  maskedJavaCache.set(lines, doc);
  while (maskedJavaCache.size > MAX_MASKED_JAVA_CACHE) {
    const oldest = maskedJavaCache.keys().next().value;
    if (oldest === undefined) break;
    maskedJavaCache.delete(oldest);
  }
  return doc;
}

function getJavaTypeIndex(doc: MaskedJavaDoc): JavaTypeIndex {
  if (doc.typeIndex) return doc.typeIndex;
  const { masked, lineStarts } = doc;
  const declRe = /(^|[^\w$.@])(class|interface|enum|record|@interface)\s+([A-Z][A-Za-z0-9_$]*)(?![\w$])/g;
  const types: TypeDeclInfo[] = [];
  const pending: TypeDeclInfo[] = [];
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(masked)) !== null) {
    const declOffset = m.index + m[1].length;
    const openBrace = masked.indexOf("{", declOffset);
    const info: TypeDeclInfo = {
      name: m[3],
      kind: m[2],
      line: lineOfIndexWithStarts(lineStarts, declOffset),
      declOffset,
      openBrace,
      closeBrace: openBrace >= 0 ? masked.length : -1,
    };
    types.push(info);
    if (openBrace >= 0) pending.push(info);
  }

  if (pending.length > 0) {
    const openStack: { info: TypeDeclInfo; depth: number }[] = [];
    let pendingIdx = 0;
    let depth = 0;
    for (let i = 0; i < masked.length; i += 1) {
      const ch = masked.charCodeAt(i);
      if (ch === 123) {
        depth += 1;
        while (pendingIdx < pending.length && pending[pendingIdx].openBrace === i) {
          openStack.push({ info: pending[pendingIdx], depth });
          pendingIdx += 1;
        }
      } else if (ch === 125) {
        while (openStack.length > 0 && openStack[openStack.length - 1].depth >= depth) {
          openStack.pop()!.info.closeBrace = i;
        }
        if (depth > 0) depth -= 1;
        if (pendingIdx >= pending.length && openStack.length === 0) break;
      }
    }
  }

  const typeByName = new Map<string, TypeDeclInfo>();
  for (let i = 0; i < types.length; i += 1) {
    const info = types[i];
    if (!typeByName.has(info.name)) typeByName.set(info.name, info);
  }

  const typeIndex: JavaTypeIndex = { types, typeByName };
  doc.typeIndex = typeIndex;
  return typeIndex;
}

function skipWsForward(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  return pos;
}

function prevNonWsIndex(text: string, pos: number): number {
  let i = pos - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  return i;
}

function wordEndingAt(text: string, endInclusive: number): string {
  let start = endInclusive;
  while (start > 0 && IDENT_CHAR.test(text[start - 1])) start -= 1;
  return text.slice(start, endInclusive + 1);
}

function wordStartingAt(text: string, start: number): string {
  let end = start;
  while (end < text.length && IDENT_CHAR.test(text[end])) end += 1;
  return text.slice(start, end);
}

function findMatchingParen(text: string, openPos: number, limit = 2048): number {
  if (text[openPos] !== "(") return -1;
  const maxEnd = Math.min(text.length, openPos + limit);
  let depth = 0;
  for (let i = openPos; i < maxEnd; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isJavaMethodDeclarationAt(
  masked: string,
  index: number,
  length: number,
  name: string,
): boolean {
  const nextPos = skipWsForward(masked, index + length);
  if (masked[nextPos] !== "(") return false;
  const prev = prevNonWsIndex(masked, index);
  if (prev < 0) return false;
  const prevCh = masked[prev];
  if (prevCh === "." || (prevCh === ":" && masked[prev - 1] === ":")) return false;

  const closeParen = findMatchingParen(masked, nextPos);
  if (closeParen < 0) return false;
  const afterParen = skipWsForward(masked, closeParen + 1);
  const afterCh = masked[afterParen] ?? "";
  let validTail = afterCh === "{" || afterCh === ";" || afterCh === ":" || afterCh === "=";
  if (!validTail && IDENT_CHAR.test(afterCh)) {
    const kw = wordStartingAt(masked, afterParen);
    validTail = kw === "throws" || kw === "default";
  }
  if (!validTail) return false;

  if (prevCh === ">" || prevCh === "]") return true;
  if (IDENT_CHAR.test(prevCh)) {
    const prevWord = wordEndingAt(masked, prev);
    return !JAVA_NON_DECL_PREV_WORDS.has(prevWord);
  }
  if ((prevCh === "{" || prevCh === ";" || prevCh === "}") && /^[A-Z]/.test(name)) {
    return afterCh === "{" || (IDENT_CHAR.test(afterCh) && wordStartingAt(masked, afterParen) === "throws");
  }
  return false;
}

function enclosingJavaType(doc: MaskedJavaDoc, absOffset: number): string | undefined {
  const { types } = getJavaTypeIndex(doc);
  for (let i = types.length - 1; i >= 0; i -= 1) {
    const t = types[i];
    if (t.openBrace >= 0 && t.openBrace <= absOffset && absOffset < t.closeBrace) {
      return t.name;
    }
  }
  return undefined;
}

function inferJavaVariableType(
  masked: string,
  absOffset: number,
  varName: string,
): { typeName: string; outerType?: string } | undefined {
  const escaped = varName.replace(/\$/g, "\\$");
  // Match `Type varName`, `Outer.Inner varName`, `Type<A, B> varName`, `Type[] varName`
  const declRe = new RegExp(
    `\\b((?:[A-Z][A-Za-z0-9_$]*\\.)?[A-Z][A-Za-z0-9_$]*)(?:\\s*<[^;{}()]*>)?(?:\\s*\\[\\s*\\])*\\s+${escaped}\\b(?=\\s*(?:[=;,):]|$))`,
    "g",
  );
  let beforeMatch: { typeName: string; outerType?: string } | undefined;
  let afterMatch: { typeName: string; outerType?: string } | undefined;
  const parseType = (raw: string) => {
    const dot = raw.lastIndexOf(".");
    if (dot > 0) return { outerType: raw.slice(0, dot), typeName: raw.slice(dot + 1) };
    return { typeName: raw };
  };
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(masked)) !== null) {
    const candidate = parseType(m[1]);
    if (!isJavaTypeName(candidate.typeName)) continue;
    if (m.index < absOffset) beforeMatch = candidate;
    else if (!afterMatch) afterMatch = candidate;
  }
  if (beforeMatch) return beforeMatch;

  // Match `var x = new TypeName(...)`
  const varNewRe = new RegExp(
    `\\bvar\\s+${escaped}\\s*=\\s*new\\s+((?:[A-Z][A-Za-z0-9_$]*\\.)?[A-Z][A-Za-z0-9_$]*)\\b`,
    "g",
  );
  let varNewMatch: { typeName: string; outerType?: string } | undefined;
  while ((m = varNewRe.exec(masked)) !== null) {
    if (m.index < absOffset) {
      const candidate = parseType(m[1]);
      if (isJavaTypeName(candidate.typeName)) varNewMatch = candidate;
    }
  }
  return varNewMatch ?? afterMatch;
}

function jvmExtraPackages(imports: ImportIndex): string[] | undefined {
  const list: string[] = [];
  if (imports.javaPackageHeader) list.push(imports.javaPackageHeader);
  for (const w of imports.javaWildcards) {
    if (!list.includes(w)) list.push(w);
  }
  return list.length > 0 ? list : undefined;
}

function buildJavaReference(
  name: string,
  javaPackage: string | undefined,
  span: { start: number; end: number },
  sourcePath: string,
  member?: string,
  extra?: Partial<Pick<FileReference, "methodKind" | "ownerType" | "sameFileLine">>,
  extraPackages?: string[],
): FileReference {
  const exts = JVM_EXTS[extname(sourcePath)] ?? ["java"];
  const sourceDir = dirname(sourcePath);
  let externalDep: ExternalDependencyRef | undefined;
  if (javaPackage) {
    externalDep = {
      ecosystem: "jvm",
      specifier: `${javaPackage}/${name}`,
      symbol: member ?? name,
    };
  } else if (extraPackages && extraPackages.length > 0) {
    externalDep = {
      ecosystem: "jvm",
      specifier: name,
      symbol: member ?? name,
      extraPackages,
    };
  }
  const base: FileReference = {
    start: span.start,
    end: span.end,
    query: name,
    typeName: name,
    exts,
    sourceDir,
    ...(member ? { member } : {}),
    ...(externalDep ? { externalDep } : {}),
    ...extra,
  };
  if (javaPackage) {
    const targetPath = `${javaPackage}/${name}`;
    const jdkPath = /^javax?\//.test(`${javaPackage}/`) ? `jdk:/${targetPath}.java` : undefined;
    return { ...base, query: targetPath, targetPath, suffix: true, ...(jdkPath ? { jdkPath } : {}) };
  }
  return base;
}

function isJavaTypeName(name: string): boolean {
  return TYPE_NAME.test(name) && !CONSTANT_NAME.test(name) && name.length >= 2;
}

function javaReference(
  line: string,
  id: { start: number; end: number; text: string },
  sourcePath: string,
  lines: readonly string[],
  lineIndex?: number,
  hoverOnly = false,
): FileReference | null {
  const name = id.text;
  const exts = JVM_EXTS[extname(sourcePath)] ?? ["java"];
  const sourceDir = dirname(sourcePath);

  const doc = getMaskedJavaDoc(lines);
  const effectiveLineIdx =
    lineIndex !== undefined && lineIndex >= 0 && lineIndex < lines.length
      ? lineIndex
      : lines.indexOf(line);
  const lineStart = effectiveLineIdx >= 0 ? doc.lineStarts[effectiveLineIdx] : -1;
  const absStart = lineStart >= 0 ? lineStart + id.start : -1;

  // Reject tokens inside comments or string literals.
  if (absStart >= 0) {
    if (doc.masked.slice(absStart, absStart + name.length) !== name) return null;
  } else {
    const maskedLine = maskJavaSource(line);
    if (maskedLine.slice(id.start, id.end) !== name) return null;
  }

  const importMatch = JAVA_IMPORT.exec(line);
  if (importMatch) {
    const segments = importMatch[2].split(".");
    const index = segments.indexOf(name);
    if (index < 0) return null;
    if (importMatch[1] && !importMatch[3] && JAVA_IDENT.test(name) && index === segments.length - 1 && index >= 2) {
      const owner = segments[index - 1];
      if (!owner || !isJavaTypeName(owner)) return null;
      return buildJavaReference(owner, segments.slice(0, index - 1).join("/"), id, sourcePath, name);
    }
    if (!isJavaTypeName(name)) return null;
    return buildJavaReference(name, segments.slice(0, index).join("/"), id, sourcePath);
  }

  if (JAVA_KEYWORDS.has(name)) return null;

  // 1. Method / constructor declaration -> Find Usages
  const isDecl =
    absStart >= 0
      ? isJavaMethodDeclarationAt(doc.masked, absStart, name.length, name)
      : isJavaMethodDeclarationAt(maskJavaSource(line), id.start, name.length, name);
  if (isDecl) {
    const ownerType = !hoverOnly && absStart >= 0 ? enclosingJavaType(doc, absStart) : undefined;
    return {
      start: id.start,
      end: id.end,
      query: name,
      member: name,
      methodKind: "declaration",
      ownerType: ownerType ?? (isJavaTypeName(name) ? name : undefined),
      exts,
      sourceDir,
    };
  }

  const currentLineNum = effectiveLineIdx >= 0 ? effectiveLineIdx + 1 : -1;

  // 2. Qualified / statically-imported ALL_CAPS constants (existing behavior + same-file nested type support)
  if (CONSTANT_NAME.test(name)) {
    const qualifier = /([A-Za-z_$][\w$]*)\s*\.\s*$/.exec(line.slice(0, id.start));
    if (qualifier && isJavaTypeName(qualifier[1])) {
      if (hoverOnly) {
        return buildJavaReference(qualifier[1], undefined, id, sourcePath, name);
      }
      const imports = importIndex(lines, "jvm");
      const extraPkgs = jvmExtraPackages(imports);
      const typeInfo = getJavaTypeIndex(doc).typeByName.get(qualifier[1]);
      const localLine = typeInfo
        ? javaDeclarationLineMasked(doc.masked, doc.lineStarts, qualifier[1], name, typeInfo)
        : undefined;
      if (localLine && localLine !== currentLineNum) {
        return buildJavaReference(
          qualifier[1],
          imports.entries.get(qualifier[1])?.javaPackage,
          id,
          sourcePath,
          name,
          { sameFileLine: localLine },
          extraPkgs,
        );
      }
      return buildJavaReference(
        qualifier[1],
        imports.entries.get(qualifier[1])?.javaPackage,
        id,
        sourcePath,
        name,
        undefined,
        extraPkgs,
      );
    }
    const imports = importIndex(lines, "jvm");
    const staticOwner = imports.entries.get(name)?.staticOwner;
    if (!qualifier && staticOwner) {
      return buildJavaReference(
        staticOwner.type,
        staticOwner.pkg || undefined,
        id,
        sourcePath,
        name,
        undefined,
        jvmExtraPackages(imports),
      );
    }
    return null;
  }

  // 3. Method calls & method references (e.g. `foo(...)`, `obj.foo(...)`, `Type.foo(...)`, `obj::foo`)
  const prefix = line.slice(0, id.start);
  const suffixText = line.slice(id.end);
  const isCall = /^\s*\(/.test(suffixText);
  const methodRefMatch = /([A-Za-z_$][\w$]*)\s*::\s*$/.exec(prefix);
  const dotQualMatch = /([A-Za-z_$][\w$]*)\s*\.\s*$/.exec(prefix);
  const chainedDot = !dotQualMatch && /\)\s*\.\s*$/.test(prefix);
  const afterNew = /\bnew\s+$/.test(prefix);

  if ((isCall || methodRefMatch) && !afterNew && !isJavaTypeName(name)) {
    if (hoverOnly) {
      return {
        start: id.start,
        end: id.end,
        query: name,
        member: name,
        methodKind: "call",
        exts,
        sourceDir,
      };
    }

    const imports = importIndex(lines, "jvm");
    const extraPkgs = jvmExtraPackages(imports);
    const typeIndex = getJavaTypeIndex(doc);
    const ownerType = absStart >= 0 ? enclosingJavaType(doc, absStart) : undefined;
    const qualifierName = dotQualMatch?.[1] ?? methodRefMatch?.[1];
    if (qualifierName) {
      if (qualifierName === "this" || qualifierName === "super") {
        if (qualifierName === "this") {
          const ownerInfo = ownerType ? typeIndex.typeByName.get(ownerType) : undefined;
          const localLine = javaMethodDeclarationLineMasked(doc.masked, doc.lineStarts, name, ownerType, ownerInfo);
          if (localLine && localLine !== currentLineNum) {
            return {
              start: id.start,
              end: id.end,
              query: name,
              member: name,
              methodKind: "call",
              ownerType,
              sameFileLine: localLine,
              exts,
              sourceDir,
            };
          }
        }
        return {
          start: id.start,
          end: id.end,
          query: name,
          member: name,
          methodKind: "call",
          ownerType,
          exts,
          sourceDir,
        };
      }

      // Static call / method reference on a TypeName (e.g. `SearchDimension.fromName(...)`, `StringUtils.isBlank(...)`)
      if (isJavaTypeName(qualifierName)) {
        const qualInfo = typeIndex.typeByName.get(qualifierName);
        const localLine = qualInfo
          ? javaDeclarationLineMasked(doc.masked, doc.lineStarts, qualifierName, name, qualInfo)
          : undefined;
        if (localLine && localLine !== currentLineNum) {
          return buildJavaReference(
            qualifierName,
            imports.entries.get(qualifierName)?.javaPackage,
            id,
            sourcePath,
            name,
            {
              methodKind: "call",
              ownerType: qualifierName,
              sameFileLine: localLine,
            },
            extraPkgs,
          );
        }
        return buildJavaReference(
          qualifierName,
          imports.entries.get(qualifierName)?.javaPackage,
          id,
          sourcePath,
          name,
          {
            methodKind: "call",
            ownerType: qualifierName,
          },
          extraPkgs,
        );
      }

      // Instance call on a variable/field/param (e.g. `dimension.getDefaultMatchMode()`, `service.resolve(...)`)
      const inferred =
        absStart >= 0 ? inferJavaVariableType(doc.masked, absStart, qualifierName) : undefined;
      if (inferred) {
        const inferredInfo = typeIndex.typeByName.get(inferred.typeName);
        const localLine = inferredInfo
          ? javaDeclarationLineMasked(doc.masked, doc.lineStarts, inferred.typeName, name, inferredInfo)
          : undefined;
        if (localLine && localLine !== currentLineNum) {
          return buildJavaReference(
            inferred.typeName,
            imports.entries.get(inferred.typeName)?.javaPackage,
            id,
            sourcePath,
            name,
            {
              methodKind: "call",
              ownerType: inferred.typeName,
              sameFileLine: localLine,
            },
            extraPkgs,
          );
        }
        const targetType =
          inferred.outerType && !imports.entries.has(inferred.typeName) ? inferred.outerType : inferred.typeName;
        const pkg = imports.entries.get(targetType)?.javaPackage;
        return buildJavaReference(
          targetType,
          pkg,
          id,
          sourcePath,
          name,
          {
            methodKind: "call",
            ownerType: inferred.typeName,
          },
          extraPkgs,
        );
      }

      // Receiver type unknown -> workspace method declaration lookup
      return {
        start: id.start,
        end: id.end,
        query: name,
        member: name,
        methodKind: "call",
        exts,
        sourceDir,
      };
    }

    if (chainedDot) {
      return {
        start: id.start,
        end: id.end,
        query: name,
        member: name,
        methodKind: "call",
        exts,
        sourceDir,
      };
    }

    // Unqualified call `resolveActiveRules(...)` -> current file, static import, or workspace fallback
    const ownerInfo = ownerType ? typeIndex.typeByName.get(ownerType) : undefined;
    const localLine = javaMethodDeclarationLineMasked(doc.masked, doc.lineStarts, name, ownerType, ownerInfo);
    if (localLine && localLine !== currentLineNum) {
      return {
        start: id.start,
        end: id.end,
        query: name,
        member: name,
        methodKind: "call",
        ownerType,
        sameFileLine: localLine,
        exts,
        sourceDir,
      };
    }
    const staticOwner = imports.entries.get(name)?.staticOwner;
    if (staticOwner) {
      return buildJavaReference(
        staticOwner.type,
        staticOwner.pkg || undefined,
        id,
        sourcePath,
        name,
        {
          methodKind: "call",
          ownerType: staticOwner.type,
        },
        extraPkgs,
      );
    }
    return {
      start: id.start,
      end: id.end,
      query: name,
      member: name,
      methodKind: "call",
      ownerType,
      exts,
      sourceDir,
    };
  }

  // 4. Type reference
  if (!isJavaTypeName(name)) return null;
  if (hoverOnly) {
    return buildJavaReference(name, undefined, id, sourcePath);
  }
  const imports = importIndex(lines, "jvm");
  const extraPkgs = jvmExtraPackages(imports);
  const localTypeLine = getJavaTypeIndex(doc).typeByName.get(name)?.line;
  if (localTypeLine && localTypeLine !== currentLineNum) {
    return buildJavaReference(
      name,
      imports.entries.get(name)?.javaPackage,
      id,
      sourcePath,
      undefined,
      { sameFileLine: localTypeLine },
      extraPkgs,
    );
  }
  return buildJavaReference(
    name,
    imports.entries.get(name)?.javaPackage,
    id,
    sourcePath,
    undefined,
    undefined,
    extraPkgs,
  );
}

// ---------------------------------------------------------------------------
// Rust navigation
// ---------------------------------------------------------------------------

function rustCrateSrcDir(sourcePath: string): string {
  const idx = sourcePath.lastIndexOf("/src/");
  if (idx >= 0) return sourcePath.slice(0, idx + 4);
  if (sourcePath.startsWith("src/")) return "src";
  return dirname(sourcePath);
}

function rustModuleDir(sourcePath: string): string {
  const dir = dirname(sourcePath);
  const base = sourcePath.slice(sourcePath.lastIndexOf("/") + 1);
  if (base === "mod.rs" || base === "lib.rs" || base === "main.rs") return dir;
  const stem = stripExt(base);
  return dir ? `${dir}/${stem}` : stem;
}

function buildRustLocalReference(
  segments: string[],
  span: { start: number; end: number },
  sourcePath: string,
): FileReference | null {
  if (segments.length < 2) return null;
  const root = segments[0];
  let baseDir: string;
  let rest = segments.slice(1);
  if (root === "crate") {
    baseDir = rustCrateSrcDir(sourcePath);
  } else if (root === "self") {
    baseDir = rustModuleDir(sourcePath);
  } else if (root === "super") {
    const base = sourcePath.slice(sourcePath.lastIndexOf("/") + 1);
    let cur = base === "mod.rs" || base === "lib.rs" || base === "main.rs" ? dirname(dirname(sourcePath)) : dirname(sourcePath);
    while (rest[0] === "super") {
      cur = dirname(cur);
      rest = rest.slice(1);
    }
    baseDir = cur;
  } else {
    return null;
  }
  if (rest.length === 0) return null;
  const targetPath = normalizeRelativePath(baseDir, rest.join("/"));
  if (!targetPath) return null;
  const member = rest[rest.length - 1];
  const query = rest.length >= 2 ? dirname(targetPath) || targetPath : targetPath;
  return {
    start: span.start,
    end: span.end,
    query,
    targetPath,
    ...(rest.length >= 2 ? { member } : {}),
    exts: ["rs"],
    sourceDir: dirname(sourcePath),
  };
}

function buildRustExternalReference(
  segments: string[],
  span: { start: number; end: number },
  sourcePath: string,
): FileReference | null {
  if (segments.length === 0) return null;
  const specifier = segments.join("::");
  const symbol = segments.length > 1 ? segments[segments.length - 1] : undefined;
  return {
    start: span.start,
    end: span.end,
    query: specifier,
    sourceDir: dirname(sourcePath),
    externalDep: {
      ecosystem: "rust",
      specifier,
      ...(symbol ? { symbol } : {}),
    },
  };
}

function rustUsePrefixBefore(useTextBeforeId: string): string[] {
  const stack: string[][] = [[]];
  let current: string[] = [];
  let i = 0;
  let afterAs = false;
  while (i < useTextBeforeId.length) {
    const ch = useTextBeforeId[i];
    if (ch === "{") {
      stack.push([...stack[stack.length - 1], ...current]);
      current = [];
      afterAs = false;
      i += 1;
    } else if (ch === "}") {
      if (stack.length > 1) stack.pop();
      current = [];
      afterAs = false;
      i += 1;
    } else if (ch === ",") {
      current = [];
      afterAs = false;
      i += 1;
    } else if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < useTextBeforeId.length && /[A-Za-z0-9_]/.test(useTextBeforeId[j])) j += 1;
      const word = useTextBeforeId.slice(i, j);
      if (word === "as") {
        afterAs = true;
      } else if (!afterAs) {
        current.push(word);
      }
      i = j;
    } else {
      i += 1;
    }
  }
  return [...stack[stack.length - 1], ...current];
}

function findEnclosingRustUsePrefix(
  line: string,
  idStart: number,
  lines: readonly string[],
  lineIndex: number,
): string | null {
  const singleMatch = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/.exec(line);
  if (singleMatch && idStart >= singleMatch[0].length) {
    return stripLineComment(line.slice(singleMatch[0].length, idStart), "//");
  }
  if (lineIndex < 0) return null;
  // Walk backwards up to 30 lines to see if we're inside a multi-line `use ... { ... };`
  const minLine = Math.max(0, lineIndex - 30);
  for (let i = lineIndex - 1; i >= minLine; i -= 1) {
    const stripped = stripLineComment(lines[i], "//");
    if (stripped.includes(";")) return null;
    const m = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/.exec(stripped);
    if (m) {
      let text = stripped.slice(m[0].length);
      for (let k = i + 1; k < lineIndex; k += 1) {
        text += " " + stripLineComment(lines[k], "//");
      }
      text += " " + stripLineComment(line.slice(0, idStart), "//");
      return text;
    }
  }
  return null;
}

function rustReference(
  line: string,
  id: { start: number; end: number; text: string },
  sourcePath: string,
  lines: readonly string[],
  lineIndex?: number,
): FileReference | null {
  const name = id.text;
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  if (RUST_KEYWORDS.has(name)) return null;
  if (!isCodeSpanInCLikeLine(line, id.start, id.end, { rustLifetimes: true })) return null;

  const effectiveLineIdx =
    lineIndex !== undefined && lineIndex >= 0 && lineIndex < lines.length
      ? lineIndex
      : lines.indexOf(line);

  // 1. External module declaration: `mod foo;` / `pub mod foo;`
  const modMatch = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/.exec(line);
  if (modMatch && modMatch[1] === name) {
    const modPos = line.indexOf(name, line.indexOf("mod") + 3);
    if (modPos === id.start) {
      const targetPath = normalizeRelativePath(rustModuleDir(sourcePath), name);
      if (!targetPath) return null;
      return {
        start: id.start,
        end: id.end,
        query: targetPath,
        targetPath,
        exts: ["rs"],
        sourceDir: dirname(sourcePath),
      };
    }
  }

  // 2. Inside a `use ...;` statement (single-line or multi-line)
  const usePrefixText = findEnclosingRustUsePrefix(line, id.start, lines, effectiveLineIdx);
  if (usePrefixText !== null) {
    const isAlias = /\bas\s+$/.test(usePrefixText);
    const prefixSegs = rustUsePrefixBefore(usePrefixText);
    const full = isAlias ? prefixSegs : [...prefixSegs, name];
    if (full.length === 0) return null;
    const root = full[0];
    if (root === "crate" || root === "super" || root === "self") {
      return buildRustLocalReference(full, id, sourcePath);
    }
    return buildRustExternalReference(full, id, sourcePath);
  }

  const imports = importIndex(lines, "rust");

  // 3. Qualified `::` path in code (e.g. `serde_json::from_str`, `tokio::time::sleep`, `crate::git_ops::discover_repositories`)
  const leftText = line.slice(0, id.start);
  const rightText = line.slice(id.end);
  const leftChainMatch = /((?:[A-Za-z_]\w*\s*::\s*)+)$/.exec(leftText);
  const hasRightSep = /^\s*::\s*[A-Za-z_]/.test(rightText);

  if (leftChainMatch || hasRightSep) {
    const leftSegs = leftChainMatch
      ? leftChainMatch[1]
          .split("::")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const chain = [...leftSegs, name];
    const first = chain[0];
    if (first === "Self") return null;
    if (first === "crate" || first === "super" || first === "self") {
      return buildRustLocalReference(chain, id, sourcePath);
    }
    const importedFirst = imports.entries.get(first)?.rust;
    if (importedFirst) {
      const expanded = [...importedFirst.segments, ...chain.slice(1)];
      return importedFirst.isLocal
        ? buildRustLocalReference(expanded, id, sourcePath)
        : buildRustExternalReference(expanded, id, sourcePath);
    }
    if (/^[a-z][a-z0-9_]*$/.test(first) && !RUST_KEYWORDS.has(first)) {
      return buildRustExternalReference(chain, id, sourcePath);
    }
    return null;
  }

  // 4. Imported identifier in code (`Deserialize`, `Mutex`, `HashMap`, `De`)
  const imported = imports.entries.get(name)?.rust;
  if (imported) {
    return imported.isLocal
      ? buildRustLocalReference(imported.segments, id, sourcePath)
      : buildRustExternalReference(imported.segments, id, sourcePath);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Python navigation
// ---------------------------------------------------------------------------

function buildPythonReference(
  moduleSpec: string,
  symbol: string | undefined,
  isRelative: boolean,
  span: { start: number; end: number },
  sourcePath: string,
): FileReference | null {
  const sourceDir = dirname(sourcePath);
  if (isRelative) {
    const dotMatch = /^(\.+)(.*)$/.exec(moduleSpec);
    if (!dotMatch) return null;
    const dots = dotMatch[1].length;
    const rest = dotMatch[2].replace(/\./g, "/");
    const up = "../".repeat(Math.max(0, dots - 1));
    if (!rest && !symbol) return null;
    const rawRel = rest ? `${up}${rest}` : `${up}${symbol}`;
    const targetPath = normalizeRelativePath(sourceDir, rawRel);
    if (!targetPath) return null;
    return {
      start: span.start,
      end: span.end,
      query: targetPath,
      targetPath,
      ...(rest && symbol ? { member: symbol } : {}),
      exts: ["py", "pyi"],
      sourceDir,
    };
  }

  const targetPath = moduleSpec.replace(/\./g, "/");
  if (!targetPath) return null;
  return {
    start: span.start,
    end: span.end,
    query: targetPath,
    targetPath,
    suffix: true,
    ...(symbol ? { member: symbol } : {}),
    exts: ["py", "pyi"],
    sourceDir,
    externalDep: {
      ecosystem: "python",
      specifier: moduleSpec,
      ...(symbol ? { symbol } : {}),
    },
  };
}

function findEnclosingPythonFromModule(lines: readonly string[], lineIndex: number): string | null {
  if (lineIndex <= 0) return null;
  const minLine = Math.max(0, lineIndex - 30);
  for (let i = lineIndex - 1; i >= minLine; i -= 1) {
    const stripped = stripLineComment(lines[i], "#");
    if (stripped.includes(")")) return null;
    const m = /^\s*from\s+(\.*[\w.]*)\s+import\s*\(/.exec(stripped);
    if (m) return m[1];
  }
  return null;
}

function pythonReference(
  line: string,
  id: { start: number; end: number; text: string },
  sourcePath: string,
  lines: readonly string[],
  lineIndex?: number,
): FileReference | null {
  const name = id.text;
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  if (PYTHON_KEYWORDS.has(name)) return null;
  if (!isCodeSpanInPythonLine(line, id.start, id.end)) return null;

  const effectiveLineIdx =
    lineIndex !== undefined && lineIndex >= 0 && lineIndex < lines.length
      ? lineIndex
      : lines.indexOf(line);

  const codeLine = stripLineComment(line, "#");

  // 1a. `from <mod> import ...` line
  const fromLine = /^\s*from\s+(\.*[\w.]*)\s+import\s+/.exec(codeLine);
  if (fromLine) {
    const modStart = codeLine.indexOf(fromLine[1], codeLine.indexOf("from") + 4);
    const modEnd = modStart + fromLine[1].length;
    const isRelative = fromLine[1].startsWith(".");
    if (id.start >= modStart && id.end <= modEnd) {
      const sliceUpToId = codeLine.slice(modStart, id.end);
      return buildPythonReference(sliceUpToId, undefined, isRelative, id, sourcePath);
    }
    if (id.start >= fromLine[0].length) {
      const beforeInImport = codeLine.slice(fromLine[0].length, id.start);
      const asMatch = /([A-Za-z_]\w*)\s+as\s+$/.exec(beforeInImport);
      const sym = asMatch ? asMatch[1] : name;
      return buildPythonReference(fromLine[1], sym, isRelative, id, sourcePath);
    }
  }

  // 1b. Inside multi-line `from <mod> import (\n  sym as alias,\n)`
  const enclosingFromMod = findEnclosingPythonFromModule(lines, effectiveLineIdx);
  if (enclosingFromMod !== null) {
    const beforeInLine = codeLine.slice(0, id.start);
    const asMatch = /([A-Za-z_]\w*)\s+as\s+$/.exec(beforeInLine);
    const sym = asMatch ? asMatch[1] : name;
    return buildPythonReference(enclosingFromMod, sym, enclosingFromMod.startsWith("."), id, sourcePath);
  }

  // 1c. `import a.b [as alias], c` line
  const impLine = /^\s*import\s+/.exec(codeLine);
  if (impLine && id.start >= impLine[0].length) {
    const before = codeLine.slice(impLine[0].length, id.start);
    const lastComma = before.lastIndexOf(",");
    const segmentBefore = before.slice(lastComma + 1);
    const asMatch = /([\w.]+)\s+as\s+$/.exec(segmentBefore);
    if (asMatch) {
      return buildPythonReference(asMatch[1], undefined, false, id, sourcePath);
    }
    const modPrefix = /([\w.]*\.)?$/.exec(segmentBefore.trimStart());
    const fullMod = (modPrefix?.[1] ?? "") + name;
    if (/^[\w.]+$/.test(fullMod)) {
      return buildPythonReference(fullMod, undefined, false, id, sourcePath);
    }
  }

  const imports = importIndex(lines, "python");

  // 2. Attribute access on an imported module (`requests.get`, `urllib.parse.urljoin`)
  const dottedLeft = /((?:[A-Za-z_]\w*\s*\.\s*)+)$/.exec(line.slice(0, id.start));
  if (dottedLeft) {
    const prefixParts = dottedLeft[1]
      .split(".")
      .map((s) => s.trim())
      .filter(Boolean);
    if (prefixParts.length > 0) {
      const rootEntry = imports.entries.get(prefixParts[0])?.python;
      if (rootEntry && !rootEntry.symbol) {
        const resolvedModParts = [rootEntry.module, ...prefixParts.slice(1)];
        const fullPrefix = resolvedModParts.join(".");
        const withId = `${fullPrefix}.${name}`;
        if (imports.pythonModules.has(withId)) {
          return buildPythonReference(withId, undefined, rootEntry.isRelative, id, sourcePath);
        }
        return buildPythonReference(fullPrefix, name, rootEntry.isRelative, id, sourcePath);
      }
    }
  }

  // 3. Imported identifier in code (`FastAPI`, `Session`, `requests`, `helper`)
  const imported = imports.entries.get(name)?.python;
  if (imported) {
    return buildPythonReference(imported.module, imported.symbol, imported.isRelative, id, sourcePath);
  }

  return null;
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript identifier navigation
// ---------------------------------------------------------------------------

function scriptReference(
  line: string,
  id: { start: number; end: number; text: string },
  sourcePath: string,
  lines: readonly string[],
): FileReference | null {
  if (!isCodeSpanInCLikeLine(line, id.start, id.end)) return null;
  const imports = importIndex(lines, "script");
  const entry = imports.entries.get(id.text);
  if (entry?.scriptPath) {
    return scriptImportReference(entry.scriptPath, id.start, id.end, sourcePath, entry.scriptSymbol);
  }
  // Clicking original exported name in `import { orig as alias } from "pkg"`
  const afterAs = /^\s+as\s+([A-Za-z_$][\w$]*)/.exec(line.slice(id.end));
  if (afterAs) {
    const aliasEntry = imports.entries.get(afterAs[1]);
    if (aliasEntry?.scriptPath && aliasEntry.scriptSymbol === id.text) {
      return scriptImportReference(aliasEntry.scriptPath, id.start, id.end, sourcePath, id.text);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Go navigation
// ---------------------------------------------------------------------------

function goReference(
  line: string,
  id: { start: number; end: number; text: string },
  sourcePath: string,
  lines: readonly string[],
  lineIndex?: number,
): FileReference | null {
  const name = id.text;
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  if (GO_KEYWORDS.has(name)) return null;
  if (!isCodeSpanInCLikeLine(line, id.start, id.end, { backtickStrings: true })) return null;

  const imports = importIndex(lines, "go");
  const effectiveLineIdx =
    lineIndex !== undefined && lineIndex >= 0 && lineIndex < lines.length
      ? lineIndex
      : lines.indexOf(line);

  // 1. `pkgAlias.Symbol` -> cursor on `Symbol`
  const qualMatch = /([A-Za-z_]\w*)\s*\.\s*$/.exec(line.slice(0, id.start));
  if (qualMatch) {
    const pkg = imports.entries.get(qualMatch[1])?.go;
    if (pkg) {
      return {
        start: id.start,
        end: id.end,
        query: `${pkg.importPath}.${name}`,
        sourceDir: dirname(sourcePath),
        externalDep: {
          ecosystem: "go",
          specifier: pkg.importPath,
          symbol: name,
        },
      };
    }
    return null;
  }

  // 2. `pkgAlias` before `.` in code, or alias on an import line
  const pkg = imports.entries.get(name)?.go;
  if (pkg) {
    const isImportLine =
      (effectiveLineIdx >= 0 && imports.goImportLines.has(effectiveLineIdx)) ||
      /^\s*import\s+/.test(line);
    if (isImportLine || /^\s*\./.test(line.slice(id.end))) {
      return {
        start: id.start,
        end: id.end,
        query: pkg.importPath,
        sourceDir: dirname(sourcePath),
        externalDep: {
          ecosystem: "go",
          specifier: pkg.importPath,
        },
      };
    }
  }

  return null;
}

export function referenceAt(
  line: string,
  offset: number,
  sourcePath: string,
  lines: readonly string[],
  lineIndex?: number,
  opts?: ReferenceAtOptions,
): FileReference | null {
  if (offset < 0 || offset > line.length || line.length > 2000) return null;
  const lang = navLanguageForPath(sourcePath);
  const quoted = quotedSpanAt(line, offset, lang);
  if (quoted) {
    const content = line.slice(quoted.start, quoted.end);
    if (lang === "go") {
      const imports = importIndex(lines, "go");
      const effectiveLineIdx =
        lineIndex !== undefined && lineIndex >= 0 && lineIndex < lines.length
          ? lineIndex
          : lines.indexOf(line);
      const isGoImport =
        (effectiveLineIdx >= 0 && imports.goImportLines.has(effectiveLineIdx)) ||
        /^\s*import\s+/.test(line);
      if (isGoImport && content.length > 0 && !/\s/.test(content)) {
        return {
          start: quoted.start,
          end: quoted.end,
          query: content,
          sourceDir: dirname(sourcePath),
          externalDep: { ecosystem: "go", specifier: content },
        };
      }
    }
    const pathRef = pathReference(content, quoted.start, quoted.end, sourcePath);
    if (pathRef) return pathRef;
    if (lang === "script" && isScriptModuleSpecifierContext(line, quoted.start, quoted.end) && isBareNpmSpecifier(content)) {
      return {
        start: quoted.start,
        end: quoted.end,
        query: content,
        sourceDir: dirname(sourcePath),
        externalDep: { ecosystem: "node", specifier: content },
      };
    }
    return null;
  }
  const id = identifierAt(line, offset) ?? (offset > 0 ? identifierAt(line, offset - 1) : null);
  if (!id) return null;
  if (lang === "jvm") return javaReference(line, id, sourcePath, lines, lineIndex, opts?.hoverOnly === true);
  if (lang === "script") return scriptReference(line, id, sourcePath, lines);
  if (lang === "rust") return rustReference(line, id, sourcePath, lines, lineIndex);
  if (lang === "python") return pythonReference(line, id, sourcePath, lines, lineIndex);
  if (lang === "go") return goReference(line, id, sourcePath, lines, lineIndex);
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
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.d.ts`, `${stem}.d.mts`, `${stem}.d.cts`);
  }
  for (const ext of SCRIPT_EXTS) candidates.push(`${targetPath}.${ext}`);
  for (const ext of SCRIPT_EXTS) candidates.push(`${targetPath}/index.${ext}`);
  return candidates;
}

function rustCandidates(targetPath: string, member?: string): string[] {
  const candidates = [targetPath, `${targetPath}.rs`, `${targetPath}/mod.rs`, `${targetPath}/lib.rs`];
  if (member && targetPath.endsWith(`/${member}`)) {
    const parent = dirname(targetPath);
    if (parent) {
      candidates.push(`${parent}.rs`, `${parent}/mod.rs`, `${parent}/lib.rs`);
    }
  }
  return candidates;
}

function pythonCandidates(targetPath: string, member?: string): string[] {
  const stems = member ? [`${targetPath}/${member}`, targetPath] : [targetPath];
  const candidates: string[] = [];
  for (const stem of stems) {
    candidates.push(`${stem}.py`, `${stem}.pyi`, `${stem}/__init__.py`, `${stem}/__init__.pyi`);
  }
  return candidates;
}

/** Probe a dependency's relative imports, including directories omitted by workspace search. */
export async function readRelativeFileReference(
  cwd: string,
  ref: FileReference,
  read: (cwd: string, path: string) => Promise<ResolvedExternalDependency["content"]>,
  isCurrent: () => boolean = () => true,
): Promise<ResolvedExternalDependency | null> {
  if (!ref.targetPath || ref.suffix || ref.typeName) return null;
  const candidates = ref.exts?.includes("rs")
    ? rustCandidates(ref.targetPath, ref.member)
    : ref.exts?.includes("py")
      ? pythonCandidates(ref.targetPath, ref.member)
      : scriptCandidates(ref.targetPath);
  for (const path of candidates) {
    if (!isCurrent()) return null;
    try {
      const content = await read(cwd, path);
      if (content.isBinary || content.content === null) continue;
      return { path: content.path, content };
    } catch {
      // Extension and directory candidates may not exist; access checks stay in the backend.
    }
  }
  return null;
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
    if (ref.exts?.includes("rs")) {
      for (const candidate of rustCandidates(ref.targetPath, ref.member)) {
        const hit = byPath.get(candidate);
        if (hit) return [hit];
      }
      return [];
    }
    if (ref.exts?.includes("py")) {
      const candidates = pythonCandidates(ref.targetPath, ref.member);
      for (const candidate of candidates) {
        const hit = byPath.get(candidate);
        if (hit) return [hit];
      }
      if (ref.suffix) {
        const sourceDir = ref.sourceDir ?? "";
        for (const candidate of candidates) {
          const suffixMatches = files.filter((entry) => entry.path.endsWith(`/${candidate}`));
          if (suffixMatches.length > 0) {
            return [...suffixMatches].sort(
              (a, b) =>
                commonPrefixLength(dirname(b.path), sourceDir) - commonPrefixLength(dirname(a.path), sourceDir),
            );
          }
        }
      }
      return [];
    }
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
  const showText = typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4;
  const walker = doc.createTreeWalker(root, showText);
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
  if (offset < 0 || !root.contains(node)) return null;
  if (node.nodeType === 3) {
    const len = node.nodeValue?.length ?? 0;
    if (offset > len) return null;
  } else if (node.nodeType === 1) {
    if (offset > node.childNodes.length) return null;
  } else {
    const len = node.nodeValue?.length ?? 0;
    if (offset > len) return null;
  }

  let total = 0;
  let found = false;

  const addAllTextLength = (cur: Node): void => {
    if (cur.nodeType === 3) {
      total += cur.nodeValue?.length ?? 0;
      return;
    }
    const children = cur.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      addAllTextLength(children[i]);
    }
  };

  const walk = (cur: Node): void => {
    if (found) return;
    if (cur === node) {
      if (cur.nodeType === 3) {
        total += offset;
        found = true;
        return;
      }
      if (cur.nodeType === 1) {
        const children = cur.childNodes;
        for (let i = 0; i < offset; i += 1) {
          addAllTextLength(children[i]);
        }
        found = true;
        return;
      }
      found = true;
      return;
    }
    if (cur.nodeType === 3) {
      total += cur.nodeValue?.length ?? 0;
      return;
    }
    const children = cur.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      walk(children[i]);
      if (found) return;
    }
  };

  walk(root);
  return found ? total : null;
}

function pushMaskedMultiline(out: string[], text: string, start: number, end: number): void {
  let pos = start;
  while (pos < end) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0 || nl >= end) {
      out.push(" ".repeat(end - pos));
      return;
    }
    if (nl > pos) out.push(" ".repeat(nl - pos));
    out.push("\n");
    pos = nl + 1;
  }
}

export function maskJavaSource(text: string): string {
  const len = text.length;
  const out: string[] = [];
  let runStart = 0;
  let i = 0;

  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        if (i > runStart) out.push(text.slice(runStart, i));
        const nl = text.indexOf("\n", i + 2);
        const end = nl < 0 ? len : nl;
        out.push(" ".repeat(end - i));
        i = end;
        runStart = i;
        continue;
      }
      if (next === 42) {
        if (i > runStart) out.push(text.slice(runStart, i));
        const start = i;
        i += 2;
        while (i < len && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) {
          i += 1;
        }
        if (i < len) i += 2;
        pushMaskedMultiline(out, text, start, i);
        runStart = i;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === 34) {
      if (i > runStart) out.push(text.slice(runStart, i));
      const start = i;
      if (text.charCodeAt(i + 1) === 34 && text.charCodeAt(i + 2) === 34) {
        i += 3;
        while (
          i < len &&
          !(text.charCodeAt(i) === 34 && text.charCodeAt(i + 1) === 34 && text.charCodeAt(i + 2) === 34)
        ) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            i += 2;
          } else {
            i += 1;
          }
        }
        if (i < len) i += 3;
        pushMaskedMultiline(out, text, start, i);
      } else {
        i += 1;
        while (i < len && text.charCodeAt(i) !== 34 && text.charCodeAt(i) !== 10) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            i += 2;
          } else {
            i += 1;
          }
        }
        if (i < len && text.charCodeAt(i) === 34) i += 1;
        pushMaskedMultiline(out, text, start, i);
      }
      runStart = i;
      continue;
    }
    if (c === 39) {
      if (i > runStart) out.push(text.slice(runStart, i));
      const start = i;
      i += 1;
      while (i < len && text.charCodeAt(i) !== 39 && text.charCodeAt(i) !== 10) {
        if (text.charCodeAt(i) === 92 && i + 1 < len) {
          i += 2;
        } else {
          i += 1;
        }
      }
      if (i < len && text.charCodeAt(i) === 39) i += 1;
      pushMaskedMultiline(out, text, start, i);
      runStart = i;
      continue;
    }
    i += 1;
  }

  if (out.length === 0) return text;
  if (i > runStart) out.push(text.slice(runStart, i));
  return out.join("");
}

function javaDeclarationLineMasked(
  masked: string,
  lineStarts: Int32Array,
  typeName: string,
  member?: string,
  typeInfo?: TypeDeclInfo,
): number | undefined {
  let typeIndex = -1;
  let kind = "";
  let open = -1;
  let typeLine = 0;

  if (typeInfo) {
    typeIndex = typeInfo.declOffset;
    kind = typeInfo.kind;
    open = typeInfo.openBrace;
    typeLine = typeInfo.line;
  } else {
    const escaped = typeName.replace(/\$/g, "\\$");
    const declaration = new RegExp(`(^|[^\\w$.@])(class|interface|enum|record|@interface)\\s+${escaped}(?![\\w$])`, "g");
    const match = declaration.exec(masked);
    if (!match) return undefined;
    typeIndex = match.index + match[1].length;
    kind = match[2];
    typeLine = lineOfIndexWithStarts(lineStarts, typeIndex);
    if (member) open = masked.indexOf("{", typeIndex);
  }

  if (typeIndex < 0) return undefined;
  if (!member) return typeLine;
  if (open < 0) return typeLine;

  const memberPattern = new RegExp(`(^|[^\\w$.])${member.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
  memberPattern.lastIndex = open;
  let depth = 0;
  let scanned = open;
  for (let match = memberPattern.exec(masked); match; match = memberPattern.exec(masked)) {
    const index = match.index + match[1].length;
    for (; scanned < index; scanned += 1) {
      const ch = masked.charCodeAt(scanned);
      if (ch === 123) depth += 1;
      else if (ch === 125) depth -= 1;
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
      return lineOfIndexWithStarts(lineStarts, index);
    }
    if (next === "(" && isJavaMethodDeclarationAt(masked, index, member.length, member)) {
      return lineOfIndexWithStarts(lineStarts, index);
    }
    if (prev >= 0 && /[\w>\]]/.test(masked[prev]) && /[=;,]/.test(next) && !(next === "=" && masked[nextAt + 1] === "=")) {
      let start = prev;
      while (start > 0 && /[\w$]/.test(masked[start - 1])) start -= 1;
      const token = masked.slice(start, prev + 1);
      if (!/^(return|new|else|case|throw|yield|assert)$/.test(token)) {
        return lineOfIndexWithStarts(lineStarts, index);
      }
    }
  }
  return typeLine;
}

export function javaDeclarationLine(text: string, typeName: string, member?: string): number | undefined {
  const masked = maskJavaSource(text);
  const lineStarts = buildLineStarts(text);
  return javaDeclarationLineMasked(masked, lineStarts, typeName, member);
}

function javaMethodDeclarationLineMasked(
  masked: string,
  lineStarts: Int32Array,
  methodName: string,
  ownerType?: string,
  ownerInfo?: TypeDeclInfo,
): number | undefined {
  if (ownerType) {
    let open = -1;
    if (ownerInfo) {
      open = ownerInfo.openBrace;
    } else {
      const escapedType = ownerType.replace(/\$/g, "\\$");
      const typeDecl = new RegExp(`(^|[^\\w$.@])(class|interface|enum|record|@interface)\\s+${escapedType}(?![\\w$])`);
      const foundType = typeDecl.exec(masked);
      if (foundType) {
        open = masked.indexOf("{", foundType.index + foundType[1].length);
      }
    }
    if (open >= 0) {
      const pattern = new RegExp(`(^|[^\\w$.])${methodName.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
      pattern.lastIndex = open;
      let depth = 0;
      let scanned = open;
      for (let m = pattern.exec(masked); m; m = pattern.exec(masked)) {
        const idx = m.index + m[1].length;
        for (; scanned < idx; scanned += 1) {
          const ch = masked.charCodeAt(scanned);
          if (ch === 123) depth += 1;
          else if (ch === 125) depth -= 1;
          if (depth === 0) break;
        }
        if (depth === 0) break;
        if (depth === 1 && isJavaMethodDeclarationAt(masked, idx, methodName.length, methodName)) {
          return lineOfIndexWithStarts(lineStarts, idx);
        }
      }
    }
  }

  const pattern = new RegExp(`(^|[^\\w$.])${methodName.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
  for (let m = pattern.exec(masked); m; m = pattern.exec(masked)) {
    const idx = m.index + m[1].length;
    if (isJavaMethodDeclarationAt(masked, idx, methodName.length, methodName)) {
      return lineOfIndexWithStarts(lineStarts, idx);
    }
  }
  return undefined;
}

/** Find a method declaration line in Java/Kotlin source, preferring `ownerType` if specified. */
export function javaMethodDeclarationLine(
  text: string,
  methodName: string,
  ownerType?: string,
): number | undefined {
  const masked = maskJavaSource(text);
  const lineStarts = buildLineStarts(text);
  return javaMethodDeclarationLineMasked(masked, lineStarts, methodName, ownerType);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstMatchingLine(lines: readonly string[], re: RegExp): number | undefined {
  for (let i = 0; i < lines.length; i += 1) {
    if (re.test(lines[i])) return i + 1;
  }
  return undefined;
}

/** Locate the 1-based declaration line of `symbol` in `content` for supported languages. */
export function declarationLineForLanguage(
  content: string,
  language: string | null | undefined,
  symbol: string,
  ownerType?: string,
): number | undefined {
  if (!content || !symbol) return undefined;
  const lang = (language ?? "").toLowerCase();
  if (lang === "java" || lang === "kotlin" || lang === "kt" || lang === "kts") {
    if (ownerType && ownerType !== symbol) {
      return javaDeclarationLine(content, ownerType, symbol) ?? javaMethodDeclarationLine(content, symbol, ownerType);
    }
    if (TYPE_NAME.test(symbol)) {
      return javaDeclarationLine(content, symbol) ?? javaMethodDeclarationLine(content, symbol);
    }
    return javaMethodDeclarationLine(content, symbol, ownerType);
  }

  const sym = escapeRegExp(symbol);
  const lines = content.split("\n");

  if (lang === "rust" || lang === "rs") {
    const pubDecl = new RegExp(
      `^\\s*pub(?:\\([^)]*\\))?\\s+(?:default\\s+)?(?:(?:async|unsafe|const)\\s+)*(?:extern\\s+(?:"[^"]*"\\s+)?)?(?:fn|struct|enum|trait|type|const|static|mod)\\s+${sym}\\b`,
    );
    const macroDecl = new RegExp(`^\\s*macro_rules!\\s+${sym}\\b`);
    const anyDecl = new RegExp(
      `^\\s*(?:default\\s+)?(?:(?:async|unsafe|const)\\s+)*(?:extern\\s+(?:"[^"]*"\\s+)?)?(?:fn|struct|enum|trait|type|const|static|mod)\\s+${sym}\\b`,
    );
    return (
      firstMatchingLine(lines, pubDecl) ??
      firstMatchingLine(lines, macroDecl) ??
      firstMatchingLine(lines, anyDecl)
    );
  }

  if (lang === "python" || lang === "py" || lang === "pyi") {
    const topDefOrClass = new RegExp(`^(?:async\\s+)?(?:def|class)\\s+${sym}\\b`);
    const anyDefOrClass = new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${sym}\\b`);
    const topAssign = new RegExp(`^${sym}\\s*(?::[^=]+)?=(?!=)`);
    return (
      firstMatchingLine(lines, topDefOrClass) ??
      firstMatchingLine(lines, anyDefOrClass) ??
      firstMatchingLine(lines, topAssign)
    );
  }

  if (
    lang === "typescript" ||
    lang === "tsx" ||
    lang === "javascript" ||
    lang === "jsx" ||
    lang === "ts" ||
    lang === "js" ||
    lang === "mts" ||
    lang === "cts" ||
    lang === "mjs" ||
    lang === "cjs"
  ) {
    const expDecl = new RegExp(
      `^\\s*export\\s+(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|const|let|var|enum)\\s+${sym}\\b`,
    );
    const plainDecl = new RegExp(
      `^\\s*(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|const|let|var|enum)\\s+${sym}\\b`,
    );
    return firstMatchingLine(lines, expDecl) ?? firstMatchingLine(lines, plainDecl);
  }

  if (lang === "go" || lang === "golang") {
    const topDecl = new RegExp(`^(?:func\\s+(?:\\([^)]+\\)\\s+)?|type\\s+|const\\s+|var\\s+)${sym}\\b`);
    const groupedConstVar = new RegExp(`^\\s+${sym}\\b(?:\\s+[^=]+)?\\s*=(?!=)`);
    return firstMatchingLine(lines, topDecl) ?? firstMatchingLine(lines, groupedConstVar);
  }

  return undefined;
}

interface JavaLookup {
  expires: number;
  promise: Promise<WorkspaceFileEntry[]>;
}

interface ExternalDepLookup {
  promise: Promise<ResolvedExternalDependency | null>;
}

const JAVA_LOOKUP_TTL_MS = 30_000;
const JAVA_LOOKUP_MAX_KEYS = 48;
const JAVA_LOOKUP_MAX_CANDIDATES = 20;
const javaLookups = new Map<string, JavaLookup>();

const MAX_EXT_DEP_CACHE = 48;
const externalDepLookups = new Map<string, ExternalDepLookup>();

export function clearJavaLookups(): void {
  javaLookups.clear();
  externalDepLookups.clear();
  maskedJavaCache.clear();
  importIndexCache.clear();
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

export function lookupExternalDependency(
  cwd: string,
  query: ExternalDependencyRef,
  sourceDir: string,
  load: () => Promise<ResolvedExternalDependency | null>,
): Promise<ResolvedExternalDependency | null> {
  const key = JSON.stringify([
    cwd,
    query.ecosystem,
    query.specifier,
    query.symbol ?? "",
    query.extraPackages ?? [],
    sourceDir,
  ]);
  const cached = externalDepLookups.get(key);
  if (cached) return cached.promise;
  const promise = load();
  const entry: ExternalDepLookup = { promise };
  externalDepLookups.delete(key);
  externalDepLookups.set(key, entry);
  while (externalDepLookups.size > MAX_EXT_DEP_CACHE) {
    const oldest = externalDepLookups.keys().next().value;
    if (oldest === undefined) break;
    externalDepLookups.delete(oldest);
  }
  // Only coalesce concurrent requests. Settled promises retain entire source files and
  // bypass the backend's freshness checks when manifests or dependency sources change.
  const release = () => {
    if (externalDepLookups.get(key) === entry) externalDepLookups.delete(key);
  };
  void promise.then(release, release);
  return promise;
}
