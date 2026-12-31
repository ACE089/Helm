import type { CodeRefData } from "../chat/composer-model";
import { buildLineStarts, offsetToLineCol } from "./code-editor-decorations";

export interface ResolvedCodeRefContext {
  selectedText: string;
  codeRef: CodeRefData | null;
}

const ABS_WINDOWS_RE = /^[a-zA-Z]:[\\/]/;
const VIRTUAL_SCHEME_RE = /^(?:jar|jdk):\/\//i;

export function joinAbsoluteFilePath(cwd: string | undefined, relOrAbsPath: string): string {
  const path = relOrAbsPath.trim();
  if (!path) return "";
  if (path.startsWith("/") || path.startsWith("~/") || ABS_WINDOWS_RE.test(path) || VIRTUAL_SCHEME_RE.test(path)) {
    return path;
  }
  const cleanCwd = (cwd ?? "").trim().replace(/\/+$/, "");
  const cleanRel = path.replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleanCwd) return cleanRel;
  return `${cleanCwd}/${cleanRel}`;
}

export function lineRangeFromCharOffsets(
  rawText: string,
  startOffset: number,
  endOffset: number,
): { startLine: number; endLine: number } {
  const len = rawText.length;
  const s = Math.max(0, Math.min(len, Math.min(startOffset, endOffset)));
  const e = Math.max(s, Math.min(len, Math.max(startOffset, endOffset)));
  const starts = buildLineStarts(rawText);
  const startPos = offsetToLineCol(starts, s);
  const endPos = offsetToLineCol(starts, e);
  let endLine = endPos.line;
  // Dragging across whole lines often lands at column 0 of the following line.
  if (e > s && endPos.col === 0 && endLine > startPos.line) {
    endLine -= 1;
  }
  return {
    startLine: Math.max(1, startPos.line),
    endLine: Math.max(Math.max(1, startPos.line), endLine),
  };
}

function closestElement(node: Node | null, selector: string): HTMLElement | null {
  if (!node) return null;
  const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  return el?.closest<HTMLElement>(selector) ?? null;
}

function isRangeEndAtStartOfElement(range: Range, el: HTMLElement): boolean {
  if (range.endOffset !== 0) return false;
  if (range.endContainer === el) return true;
  let cur: Node | null = range.endContainer;
  while (cur && cur !== el) {
    if (cur.previousSibling) return false;
    cur = cur.parentNode;
  }
  return cur === el;
}

function resolveDomCodeLineRange(
  container: HTMLElement,
  range: Range,
): { startLine: number; endLine: number } | null {
  const startEl = closestElement(range.startContainer, "[data-code-line]");
  const endEl = closestElement(range.endContainer, "[data-code-line]");
  let startLine = startEl ? Number(startEl.dataset.codeLine) : 0;
  let endLine = endEl ? Number(endEl.dataset.codeLine) : 0;

  if (startLine >= 1 && endLine >= 1) {
    if (endEl && endLine > startLine && isRangeEndAtStartOfElement(range, endEl)) {
      endLine -= 1;
    }
    return {
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
    };
  }

  const lineEls = Array.from(container.querySelectorAll<HTMLElement>("[data-code-line]"));
  let minLine = Number.POSITIVE_INFINITY;
  let maxLine = 0;
  let lastMatchedEl: HTMLElement | null = null;
  for (const el of lineEls) {
    let hit = false;
    if (typeof range.intersectsNode === "function") {
      try {
        hit = range.intersectsNode(el);
      } catch {
        hit = false;
      }
    }
    if (!hit) continue;
    const ln = Number(el.dataset.codeLine);
    if (!Number.isSafeInteger(ln) || ln < 1) continue;
    if (ln < minLine) minLine = ln;
    if (ln >= maxLine) {
      maxLine = ln;
      lastMatchedEl = el;
    }
  }
  if (!Number.isFinite(minLine) || maxLine < 1) return null;
  if (lastMatchedEl && maxLine > minLine && isRangeEndAtStartOfElement(range, lastMatchedEl)) {
    maxLine -= 1;
  }
  return { startLine: minLine, endLine: Math.max(minLine, maxLine) };
}

export function resolveFileCodeRefContext(params: {
  fullPath: string;
  rawText: string;
  codeLines: readonly string[];
  editable: boolean;
  editableSelection?: { start: number; end: number } | null;
  virtualSelectAll?: boolean;
  container: HTMLElement | null;
  domSelection: Selection | null;
  eventTarget: HTMLElement | null;
  fallbackLine?: number | null;
}): ResolvedCodeRefContext {
  const {
    fullPath,
    rawText,
    codeLines,
    editable,
    editableSelection,
    virtualSelectAll,
    container,
    domSelection,
    eventTarget,
    fallbackLine,
  } = params;

  const makeRef = (startLine: number, endLine: number): CodeRefData | null => {
    if (!fullPath || !Number.isSafeInteger(startLine) || startLine < 1) return null;
    return { path: fullPath, startLine, endLine: Math.max(startLine, endLine) };
  };

  if (virtualSelectAll && codeLines.length > 0) {
    return {
      selectedText: codeLines.join("\n"),
      codeRef: makeRef(1, codeLines.length),
    };
  }

  if (editable && editableSelection && editableSelection.start !== editableSelection.end) {
    const s = Math.min(editableSelection.start, editableSelection.end);
    const e = Math.max(editableSelection.start, editableSelection.end);
    const lines = lineRangeFromCharOffsets(rawText, s, e);
    return {
      selectedText: rawText.slice(s, e),
      codeRef: makeRef(lines.startLine, lines.endLine),
    };
  }

  if (
    domSelection &&
    domSelection.rangeCount > 0 &&
    !domSelection.isCollapsed &&
    container &&
    domSelection.anchorNode &&
    container.contains(domSelection.anchorNode)
  ) {
    const selectedText = domSelection.toString();
    const range = domSelection.getRangeAt(0);
    const lines = resolveDomCodeLineRange(container, range);
    if (lines) {
      return {
        selectedText,
        codeRef: makeRef(lines.startLine, lines.endLine),
      };
    }
    return {
      selectedText,
      codeRef: fallbackLine && fallbackLine >= 1 ? makeRef(fallbackLine, fallbackLine) : null,
    };
  }

  // Collapsed selection: resolve the clicked line or active cursor line.
  const targetLineEl = eventTarget?.closest<HTMLElement>("[data-code-line], [data-line-number]");
  const clickedLine = Number(targetLineEl?.dataset.codeLine ?? targetLineEl?.dataset.lineNumber ?? "0");
  if (Number.isSafeInteger(clickedLine) && clickedLine >= 1) {
    return { selectedText: "", codeRef: makeRef(clickedLine, clickedLine) };
  }
  if (editable && editableSelection) {
    const lines = lineRangeFromCharOffsets(rawText, editableSelection.start, editableSelection.start);
    return { selectedText: "", codeRef: makeRef(lines.startLine, lines.endLine) };
  }
  if (fallbackLine && Number.isSafeInteger(fallbackLine) && fallbackLine >= 1) {
    return { selectedText: "", codeRef: makeRef(fallbackLine, fallbackLine) };
  }
  return { selectedText: "", codeRef: null };
}

function resolveDiffWorkspacePath(cwd: string, repoRelPath: string, filePath: string): string {
  const rel = repoRelPath && repoRelPath !== "." ? `${repoRelPath.replace(/\/+$/, "")}/${filePath.replace(/^\/+/, "")}` : filePath;
  return joinAbsoluteFilePath(cwd, rel);
}

export function resolveDiffCodeRefContext(params: {
  cwd: string;
  repoRelPath: string;
  filePath: string;
  oldPath?: string | null;
  container: HTMLElement | null;
  eventTarget: HTMLElement | null;
  domSelection: Selection | null;
  activeElement?: Element | null;
}): ResolvedCodeRefContext {
  const { cwd, repoRelPath, filePath, oldPath, container, eventTarget, domSelection, activeElement } = params;
  const newFullPath = resolveDiffWorkspacePath(cwd, repoRelPath, filePath);
  const oldFullPath = resolveDiffWorkspacePath(cwd, repoRelPath, oldPath || filePath);

  // 1. Active inline-edit textarea inside diff
  const activeTa =
    activeElement &&
    activeElement.tagName === "TEXTAREA" &&
    container?.contains(activeElement)
      ? (activeElement as HTMLTextAreaElement)
      : null;
  const ta = eventTarget?.closest?.("textarea") ?? activeTa;
  if (ta && container?.contains(ta)) {
    const runStart = Number(ta.dataset.diffRunStart ?? "0");
    const s = Math.min(ta.selectionStart, ta.selectionEnd);
    const e = Math.max(ta.selectionStart, ta.selectionEnd);
    const selectedText = e > s ? ta.value.slice(s, e) : "";
    if (Number.isSafeInteger(runStart) && runStart >= 1) {
      const local = lineRangeFromCharOffsets(ta.value, s, e);
      return {
        selectedText,
        codeRef: {
          path: newFullPath,
          startLine: runStart + local.startLine - 1,
          endLine: runStart + local.endLine - 1,
        },
      };
    }
    if (selectedText) {
      return { selectedText, codeRef: null };
    }
  }

  // 2. Non-collapsed DOM selection inside diff container
  if (
    domSelection &&
    domSelection.rangeCount > 0 &&
    !domSelection.isCollapsed &&
    container &&
    domSelection.anchorNode &&
    container.contains(domSelection.anchorNode)
  ) {
    const selectedText = domSelection.toString();
    const range = domSelection.getRangeAt(0);
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>("[data-diff-new-line], [data-diff-old-line]"),
    );
    const matchedRows: HTMLElement[] = [];
    for (const row of rows) {
      let hit = false;
      if (typeof range.intersectsNode === "function") {
        try {
          hit = range.intersectsNode(row);
        } catch {
          hit = false;
        }
      }
      if (hit) matchedRows.push(row);
    }

    if (matchedRows.length > 1) {
      const lastRow = matchedRows[matchedRows.length - 1];
      const lastCodeEl = lastRow.querySelector<HTMLElement>("[data-diff-code-line]") ?? lastRow;
      if (isRangeEndAtStartOfElement(range, lastRow) || isRangeEndAtStartOfElement(range, lastCodeEl)) {
        matchedRows.pop();
      }
    }

    const newLines: number[] = [];
    const oldLines: number[] = [];
    for (const row of matchedRows) {
      const n = Number(row.dataset.diffNewLine ?? "0");
      if (Number.isSafeInteger(n) && n >= 1) newLines.push(n);
      const o = Number(row.dataset.diffOldLine ?? "0");
      if (Number.isSafeInteger(o) && o >= 1) oldLines.push(o);
    }

    const startSide = closestElement(range.startContainer, "[data-diff-side]")?.dataset.diffSide;
    const endSide = closestElement(range.endContainer, "[data-diff-side]")?.dataset.diffSide;
    const strictlySplitLeft = startSide === "left" && endSide === "left";

    if (!strictlySplitLeft && newLines.length > 0) {
      const startLine = Math.min(...newLines);
      const endLine = Math.max(...newLines);
      return {
        selectedText,
        codeRef: { path: newFullPath, startLine, endLine },
      };
    }
    if (oldLines.length > 0) {
      const startLine = Math.min(...oldLines);
      const endLine = Math.max(...oldLines);
      return {
        selectedText,
        codeRef: { path: oldFullPath, startLine, endLine },
      };
    }
    return { selectedText, codeRef: null };
  }

  // 3. Collapsed selection: resolve right-clicked diff row
  const clickedRow = eventTarget?.closest<HTMLElement>("[data-diff-new-line], [data-diff-old-line]");
  const clickedNew = Number(clickedRow?.dataset.diffNewLine ?? "0");
  if (Number.isSafeInteger(clickedNew) && clickedNew >= 1) {
    return {
      selectedText: "",
      codeRef: { path: newFullPath, startLine: clickedNew, endLine: clickedNew },
    };
  }
  const clickedOld = Number(clickedRow?.dataset.diffOldLine ?? "0");
  if (Number.isSafeInteger(clickedOld) && clickedOld >= 1) {
    return {
      selectedText: "",
      codeRef: { path: oldFullPath, startLine: clickedOld, endLine: clickedOld },
    };
  }
  return { selectedText: "", codeRef: null };
}
