import type { WorkspaceFileEntry } from "../bridge/types";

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
const JAVA_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PATH_WITH_EXT = /^[\w@.+-]+(?:\/[\w@.+-]+)+\.[A-Za-z0-9]+$/;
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
        if (owner && TYPE_NAME.test(owner) && JAVA_IDENT.test(name) && !index.has(name)) {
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

interface MaskedJavaDoc {
  text: string;
  masked: string;
  lineStarts: number[];
}

const maskedJavaCache = new WeakMap<readonly string[], MaskedJavaDoc>();

function getMaskedJavaDoc(lines: readonly string[]): MaskedJavaDoc {
  const cached = maskedJavaCache.get(lines);
  if (cached) return cached;
  const text = lines.join("\n");
  const masked = maskJavaSource(text);
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const doc = { text, masked, lineStarts };
  maskedJavaCache.set(lines, doc);
  return doc;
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

function enclosingJavaType(masked: string, absOffset: number): string | undefined {
  const declRe = /(^|[^\w$.@])(?:class|interface|enum|record|@interface)\s+([A-Z][A-Za-z0-9_$]*)(?![\w$])/g;
  const openStack: { name: string; depth: number }[] = [];
  const pending: { name: string; openBrace: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(masked)) !== null) {
    const pos = m.index + m[1].length;
    if (pos > absOffset) break;
    const brace = masked.indexOf("{", pos);
    if (brace >= 0 && brace <= absOffset) {
      pending.push({ name: m[2], openBrace: brace });
    }
  }
  if (pending.length === 0) return undefined;
  let pendingIdx = 0;
  let depth = 0;
  for (let i = 0; i <= absOffset && i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === "{") {
      depth += 1;
      while (pendingIdx < pending.length && pending[pendingIdx].openBrace === i) {
        openStack.push({ name: pending[pendingIdx].name, depth });
        pendingIdx += 1;
      }
    } else if (ch === "}") {
      while (openStack.length > 0 && openStack[openStack.length - 1].depth >= depth) {
        openStack.pop();
      }
      if (depth > 0) depth -= 1;
    }
  }
  return openStack[openStack.length - 1]?.name;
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

function buildJavaReference(
  name: string,
  javaPackage: string | undefined,
  span: { start: number; end: number },
  sourcePath: string,
  member?: string,
  extra?: Partial<Pick<FileReference, "methodKind" | "ownerType" | "sameFileLine">>,
): FileReference {
  const exts = JVM_EXTS[extname(sourcePath)] ?? ["java"];
  const sourceDir = dirname(sourcePath);
  const base: FileReference = {
    start: span.start,
    end: span.end,
    query: name,
    typeName: name,
    exts,
    sourceDir,
    ...(member ? { member } : {}),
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
    if (importMatch[1] && JAVA_IDENT.test(name) && index >= 2) {
      const owner = segments[index - 1];
      if (!owner || !isJavaTypeName(owner)) return null;
      return buildJavaReference(owner, segments.slice(0, index - 1).join("/"), id, sourcePath, name);
    }
    if (!isJavaTypeName(name)) return null;
    return buildJavaReference(name, segments.slice(0, index).join("/"), id, sourcePath);
  }

  if (JAVA_KEYWORDS.has(name)) return null;

  const imports = importIndex(lines);
  const currentLineNum = effectiveLineIdx >= 0 ? effectiveLineIdx + 1 : -1;
  const ownerType = absStart >= 0 ? enclosingJavaType(doc.masked, absStart) : undefined;

  // 1. Method / constructor declaration -> Find Usages
  const isDecl =
    absStart >= 0
      ? isJavaMethodDeclarationAt(doc.masked, absStart, name.length, name)
      : isJavaMethodDeclarationAt(maskJavaSource(line), id.start, name.length, name);
  if (isDecl) {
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

  // 2. Qualified / statically-imported ALL_CAPS constants (existing behavior + same-file nested type support)
  if (CONSTANT_NAME.test(name)) {
    const qualifier = /([A-Za-z_$][\w$]*)\s*\.\s*$/.exec(line.slice(0, id.start));
    if (qualifier && isJavaTypeName(qualifier[1])) {
      const localLine = javaDeclarationLine(doc.text, qualifier[1], name);
      if (localLine && localLine !== currentLineNum) {
        return buildJavaReference(qualifier[1], imports.get(qualifier[1])?.javaPackage, id, sourcePath, name, {
          sameFileLine: localLine,
        });
      }
      return buildJavaReference(qualifier[1], imports.get(qualifier[1])?.javaPackage, id, sourcePath, name);
    }
    const staticOwner = imports.get(name)?.staticOwner;
    if (!qualifier && staticOwner) {
      return buildJavaReference(staticOwner.type, staticOwner.pkg || undefined, id, sourcePath, name);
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
    const qualifierName = dotQualMatch?.[1] ?? methodRefMatch?.[1];
    if (qualifierName) {
      if (qualifierName === "this" || qualifierName === "super") {
        if (qualifierName === "this") {
          const localLine = javaMethodDeclarationLine(doc.text, name, ownerType);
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
        const localLine = javaDeclarationLine(doc.text, qualifierName, name);
        if (localLine && localLine !== currentLineNum) {
          return buildJavaReference(qualifierName, imports.get(qualifierName)?.javaPackage, id, sourcePath, name, {
            methodKind: "call",
            ownerType: qualifierName,
            sameFileLine: localLine,
          });
        }
        return buildJavaReference(qualifierName, imports.get(qualifierName)?.javaPackage, id, sourcePath, name, {
          methodKind: "call",
          ownerType: qualifierName,
        });
      }

      // Instance call on a variable/field/param (e.g. `dimension.getDefaultMatchMode()`, `sessionSearchFilter.resolveActiveRules(...)`)
      const inferred =
        absStart >= 0 ? inferJavaVariableType(doc.masked, absStart, qualifierName) : undefined;
      if (inferred) {
        const localLine = javaDeclarationLine(doc.text, inferred.typeName, name);
        if (localLine && localLine !== currentLineNum) {
          return buildJavaReference(
            inferred.typeName,
            imports.get(inferred.typeName)?.javaPackage,
            id,
            sourcePath,
            name,
            {
              methodKind: "call",
              ownerType: inferred.typeName,
              sameFileLine: localLine,
            },
          );
        }
        const targetType =
          inferred.outerType && !imports.has(inferred.typeName) ? inferred.outerType : inferred.typeName;
        const pkg = imports.get(targetType)?.javaPackage;
        return buildJavaReference(targetType, pkg, id, sourcePath, name, {
          methodKind: "call",
          ownerType: inferred.typeName,
        });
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
    const localLine = javaMethodDeclarationLine(doc.text, name, ownerType);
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
    const staticOwner = imports.get(name)?.staticOwner;
    if (staticOwner) {
      return buildJavaReference(staticOwner.type, staticOwner.pkg || undefined, id, sourcePath, name, {
        methodKind: "call",
        ownerType: staticOwner.type,
      });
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
  const localTypeLine = javaDeclarationLine(doc.text, name);
  if (localTypeLine && localTypeLine !== currentLineNum) {
    return buildJavaReference(name, imports.get(name)?.javaPackage, id, sourcePath, undefined, {
      sameFileLine: localTypeLine,
    });
  }
  return buildJavaReference(name, imports.get(name)?.javaPackage, id, sourcePath);
}

export function referenceAt(
  line: string,
  offset: number,
  sourcePath: string,
  lines: readonly string[],
  lineIndex?: number,
): FileReference | null {
  if (offset < 0 || offset > line.length || line.length > 2000) return null;
  const quoted = quotedSpanAt(line, offset);
  if (quoted) {
    return pathReference(line.slice(quoted.start, quoted.end), quoted.start, quoted.end, sourcePath);
  }
  const id = identifierAt(line, offset) ?? (offset > 0 ? identifierAt(line, offset - 1) : null);
  if (!id) return null;
  const ext = extname(sourcePath);
  if (ext in JVM_EXTS) return javaReference(line, id, sourcePath, lines, lineIndex);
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
    if (next === "(" && isJavaMethodDeclarationAt(masked, index, member.length, member)) {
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

/** Find a method declaration line in Java/Kotlin source, preferring `ownerType` if specified. */
export function javaMethodDeclarationLine(
  text: string,
  methodName: string,
  ownerType?: string,
): number | undefined {
  const masked = maskJavaSource(text);
  if (ownerType) {
    const escapedType = ownerType.replace(/\$/g, "\\$");
    const typeDecl = new RegExp(`(^|[^\\w$.@])(class|interface|enum|record|@interface)\\s+${escapedType}(?![\\w$])`);
    const foundType = typeDecl.exec(masked);
    if (foundType) {
      const open = masked.indexOf("{", foundType.index + foundType[1].length);
      if (open >= 0) {
        const pattern = new RegExp(`(^|[^\\w$.])${methodName.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
        pattern.lastIndex = open;
        let depth = 0;
        let scanned = open;
        for (let m = pattern.exec(masked); m; m = pattern.exec(masked)) {
          const idx = m.index + m[1].length;
          for (; scanned < idx; scanned += 1) {
            const ch = masked[scanned];
            if (ch === "{") depth += 1;
            else if (ch === "}") depth -= 1;
            if (depth === 0) break;
          }
          if (depth === 0) break;
          if (depth === 1 && isJavaMethodDeclarationAt(masked, idx, methodName.length, methodName)) {
            return lineOfIndex(masked, idx);
          }
        }
      }
    }
  }

  const pattern = new RegExp(`(^|[^\\w$.])${methodName.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
  for (let m = pattern.exec(masked); m; m = pattern.exec(masked)) {
    const idx = m.index + m[1].length;
    if (isJavaMethodDeclarationAt(masked, idx, methodName.length, methodName)) {
      return lineOfIndex(masked, idx);
    }
  }
  return undefined;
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
