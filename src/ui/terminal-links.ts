import type {
  IBufferCell,
  IBufferRange,
  ILink,
  ILinkHandler,
  ILinkProvider,
  Terminal,
} from "@xterm/xterm";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import { msg } from "../locale";
import { writeClipboardText } from "./clipboard";

const MAX_CLICK_MOVE_PX = 8;
const CLICK_FLASH_MS = 160;
const MAX_WRAP_SCAN_ROWS = 32;
const URL_PATTERN = /https?:\/\/[^\s<>"'`\\\u2500-\u259f]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'"`\\>。\uff0c\u3001\uff1b\uff1a\uff1a\uff01\uff1f\u300b\u3011\u300d\u300f\u201d\u2019\uff09]$/;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

export interface TerminalLinkController {
  /** Pass to `new Terminal({ linkHandler: links.linkHandler, ... })`. */
  linkHandler: ILinkHandler;
  /** Call right after `term.open(host)` to attach Cmd+hover highlight, Cmd+click capture, multi-row OSC 8 range expansion, and soft-wrapped plain-text URL provider. */
  attach(term: Terminal): void;
  /** Call on React re-mount of a cached terminal screen to re-bind window key listeners. */
  onAttach?(): void;
  /** Call on React unmount (panel collapse/tab switch while screen stays cached): hides highlight/tooltip and clears active drag/window listeners. */
  onDetach(): void;
  /** Call on permanent tab close before `term.dispose()`: cleans up everything and restores wrapped OscLinkProvider. */
  dispose(): void;
}

interface PointerState {
  x: number;
  y: number;
  button: number;
  maxDistance: number;
}

interface ResolvedTerminalLink {
  url: string;
  range: IBufferRange;
}

interface ActiveCmdPress {
  url: string;
  range: IBufferRange;
  startX: number;
  startY: number;
  maxDistance: number;
}

interface OscLinkDataLike {
  id?: string;
  uri: string;
}

interface OscLinkServiceLike {
  getLinkData(linkId: number): OscLinkDataLike | undefined;
}

interface InternalBufferLineLike {
  isWrapped?: boolean;
  length: number;
  loadCell(col: number, cell: IBufferCell): IBufferCell | undefined;
  getTrimmedLength?(): number;
}

interface BufferLinesLike {
  length: number;
  get(index: number): InternalBufferLineLike | undefined;
}

interface LinkProviderLike {
  provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void;
}

interface RenderDimensionsLike {
  css?: {
    cell?: {
      width?: number;
      height?: number;
    };
  };
}

interface XtermCoreLike {
  screenElement?: HTMLElement;
  _linkProviderService?: { linkProviders?: LinkProviderLike[] };
  _oscLinkService?: OscLinkServiceLike;
  _bufferService?: { buffer?: { lines?: BufferLinesLike; ydisp?: number } };
  _renderService?: { dimensions?: RenderDimensionsLike };
}

interface OscSpan {
  startX: number; // 1-based inclusive
  endX: number; // 1-based inclusive
  urlId: number;
  uri: string;
  id: string | undefined;
  text: string;
  trimmedLength: number;
}

interface MatchedTextUrl {
  url: string;
  start: number; // UTF-16 offset inclusive
  end: number; // UTF-16 offset exclusive
}

function isLinkModifier(event: {
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
}): boolean {
  return Boolean(event.metaKey) && !event.altKey && !event.shiftKey && !event.ctrlKey;
}

/** Validate that a string is an http/https URL without whitespace or control characters. */
export function parseWebUrl(raw: string): string | null {
  if (!raw || CONTROL_OR_SPACE_RE.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Open a terminal URL through Helm's backend bridge with Guard-aware fallback. */
export async function openTerminalLink(rawUrl: string): Promise<void> {
  const url = parseWebUrl(rawUrl);
  if (!url) {
    useApp.getState().showToast(
      msg("无法打开链接：{message}", { message: msg("只能打开 http 或 https 链接") }),
      "error",
    );
    return;
  }
  try {
    await bridge.openExternal(url);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const message =
      (error as { message?: string } | null)?.message ??
      (error instanceof Error ? error.message : String(error ?? ""));
    if (code === "guard_required") {
      const copied = await writeClipboardText(url);
      if (copied) {
        useApp.getState().showToast(msg("已复制链接，请在 ClaudeGuard 的隔离浏览器中打开"), "info");
      } else {
        useApp.getState().showToast(msg("Claude 相关链接需在 ClaudeGuard 的隔离浏览器中打开"), "warn");
      }
      return;
    }
    useApp.getState().showToast(
      message ? msg("无法打开链接：{message}", { message }) : msg("无法打开链接"),
      "error",
    );
  }
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count++;
  }
  return count;
}

function trimMatchedUrl(candidate: string): string {
  let url = candidate;
  while (url.length > 0) {
    if (TRAILING_PUNCT_RE.test(url)) {
      url = url.slice(0, -1);
      continue;
    }
    const last = url[url.length - 1];
    if (last === ")" && countChar(url, ")") > countChar(url, "(")) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(url, "]") > countChar(url, "[")) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(url, "}") > countChar(url, "{")) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function matchUrlsInText(text: string): MatchedTextUrl[] {
  const matches: MatchedTextUrl[] = [];
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const raw = match[0];
    // Split comma/semicolon-chained URLs (e.g. "https://a.com,https://b.com") without breaking
    // query values like "?redirect=https://b.com".
    const chainSplit = /[,;](?=https?:\/\/)/i.exec(raw);
    const segment = chainSplit ? raw.slice(0, chainSplit.index) : raw;
    if (chainSplit) {
      URL_PATTERN.lastIndex = match.index + chainSplit.index + 1;
    }
    const trimmed = trimMatchedUrl(segment);
    const url = parseWebUrl(trimmed);
    if (!url) continue;
    matches.push({ url, start: match.index, end: match.index + trimmed.length });
  }
  return matches;
}

function lineTrimmedLength(line: { length: number; getTrimmedLength?: () => number }): number {
  if (typeof line.getTrimmedLength === "function") return line.getTrimmedLength();
  return line.length;
}

function isCellInRange(col: number, row: number, range: IBufferRange, cols: number): boolean {
  const width = Math.max(1, cols);
  const start = range.start.y * width + range.start.x;
  const end = range.end.y * width + range.end.x;
  const pos = row * width + col;
  return start <= pos && pos <= end;
}

function rangesEqual(a: IBufferRange | undefined, b: IBufferRange | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.start.x === b.start.x &&
    a.start.y === b.start.y &&
    a.end.x === b.end.x &&
    a.end.y === b.end.y
  );
}

function readBufferLinksInLine(
  term: Terminal,
  bufferLineNumber: number,
  callbacks: Pick<ILinkHandler, "activate" | "hover" | "leave">,
): ILink[] | undefined {
  const buffer = term.buffer.active;
  const lineIndex = bufferLineNumber - 1;
  if (lineIndex < 0 || lineIndex >= buffer.length || !buffer.getLine(lineIndex)) return undefined;

  let startLine = lineIndex;
  let back = 0;
  while (startLine > 0 && back < MAX_WRAP_SCAN_ROWS && buffer.getLine(startLine)?.isWrapped) {
    startLine--;
    back++;
  }

  let endLine = lineIndex;
  let forward = 0;
  while (
    endLine + 1 < buffer.length &&
    forward < MAX_WRAP_SCAN_ROWS &&
    buffer.getLine(endLine + 1)?.isWrapped
  ) {
    endLine++;
    forward++;
  }

  const cell = buffer.getNullCell();
  let text = "";
  const charStarts: Array<{ x: number; y: number }> = [];
  const charEnds: Array<{ x: number; y: number }> = [];

  for (let row = startLine; row <= endLine; row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    const isFinalRow = row === endLine;
    let limit = isFinalRow ? lineTrimmedLength(line) : line.length;
    if (isFinalRow && typeof (line as { getTrimmedLength?: unknown }).getTrimmedLength !== "function") {
      // Public xterm BufferLineApiView omits getTrimmedLength(); find the rightmost non-empty cell
      // so we don't allocate trailing spaces across full terminal width.
      while (limit > 0) {
        if (!line.getCell(limit - 1, cell)) break;
        if (cell.getWidth() !== 0 && cell.getChars()) break;
        limit -= 1;
      }
    }
    const oneBasedY = row + 1;

    for (let col = 0; col < limit; col++) {
      if (!line.getCell(col, cell)) break;
      const width = cell.getWidth();
      if (width === 0) continue;
      const rawChars = cell.getChars();
      // On wrapped rows, leave an empty trailing cell after a wrapped wide char out of the text.
      if (!rawChars && !isFinalRow && col === limit - 1) continue;
      const chars = rawChars || " ";
      const startPos = { x: col + 1, y: oneBasedY };
      const endPos = { x: col + width, y: oneBasedY };
      for (let i = 0; i < chars.length; i++) {
        charStarts.push(startPos);
        charEnds.push(endPos);
      }
      text += chars;
    }
  }

  if (!text.includes("://")) return undefined;

  const matches = matchUrlsInText(text);
  if (matches.length === 0) return undefined;

  const links: ILink[] = [];
  for (const matched of matches) {
    const start = charStarts[matched.start];
    const end = charEnds[matched.end - 1];
    if (!start || !end) continue;
    // xterm's ILinkProvider contract expects links returned for bufferLineNumber to intersect that row.
    if (bufferLineNumber < start.y || bufferLineNumber > end.y) continue;
    const range: IBufferRange = { start, end };
    links.push({
      text: matched.url,
      range,
      // Visual highlight and pointer cursor are driven exclusively by Cmd+hover.
      decorations: { underline: false, pointerCursor: false },
      activate: (event, uri) => callbacks.activate(event, uri, range),
      hover: callbacks.hover ? (event, uri) => callbacks.hover!(event, uri, range) : undefined,
      leave: callbacks.leave ? (event, uri) => callbacks.leave!(event, uri, range) : undefined,
    });
  }
  return links.length > 0 ? links : undefined;
}

function getExtendedUrlId(cell: IBufferCell): number {
  const extended = cell as IBufferCell & {
    hasExtendedAttrs?: () => boolean;
    extended?: { urlId?: number };
  };
  if (typeof extended.hasExtendedAttrs !== "function" || !extended.hasExtendedAttrs()) return 0;
  return typeof extended.extended?.urlId === "number" ? extended.extended.urlId : 0;
}

function readOscSpansOnLine(
  line: InternalBufferLineLike,
  targetUri: string,
  oscLinkService: OscLinkServiceLike,
  cell: IBufferCell,
): OscSpan[] {
  if (typeof line.loadCell !== "function") return [];
  const trimmedLength = lineTrimmedLength(line);
  const spans: OscSpan[] = [];
  let currentUrlId = 0;
  let currentStart = -1;
  let currentText = "";

  const flush = (endExclusive: number) => {
    if (currentStart === -1 || currentUrlId === 0) return;
    const data = oscLinkService.getLinkData(currentUrlId);
    if (data && data.uri === targetUri) {
      spans.push({
        startX: currentStart + 1,
        endX: endExclusive,
        urlId: currentUrlId,
        uri: data.uri,
        id: data.id,
        text: currentText,
        trimmedLength,
      });
    }
    currentStart = -1;
    currentUrlId = 0;
    currentText = "";
  };

  for (let col = 0; col < trimmedLength; col++) {
    if (!line.loadCell(col, cell)) break;
    const urlId = getExtendedUrlId(cell);
    if (urlId === 0) {
      flush(col);
      continue;
    }
    if (currentUrlId !== 0 && urlId !== currentUrlId) {
      flush(col);
    }
    if (currentStart === -1) {
      currentStart = col;
      currentUrlId = urlId;
      currentText = "";
    }
    if (cell.getWidth() !== 0) {
      currentText += cell.getChars() || " ";
    }
  }
  flush(trimmedLength);
  return spans;
}

function canMergeOscSpans(
  upper: OscSpan,
  lower: OscSpan,
  lowerLine: InternalBufferLineLike,
): boolean {
  if (upper.uri !== lower.uri) return false;
  if (upper.urlId === lower.urlId) return true;
  if (upper.id !== undefined || lower.id !== undefined) return false;
  if (lowerLine.isWrapped) return true;
  return (
    upper.startX === lower.startX &&
    upper.endX === upper.trimmedLength &&
    upper.uri.includes(upper.text + lower.text)
  );
}

function findMatchingSpan(
  spans: OscSpan[],
  anchor: OscSpan,
  lowerLine: InternalBufferLineLike,
  direction: "up" | "down",
): OscSpan | undefined {
  const matches = spans.filter((candidate) =>
    direction === "up"
      ? canMergeOscSpans(candidate, anchor, lowerLine)
      : canMergeOscSpans(anchor, candidate, lowerLine),
  );
  if (matches.length === 0) return undefined;
  return (
    matches.find((candidate) => candidate.urlId === anchor.urlId) ??
    matches.find((candidate) => candidate.startX === anchor.startX) ??
    matches[0]
  );
}

function expandOscSpanRange(
  bufferLines: BufferLinesLike,
  oscLinkService: OscLinkServiceLike,
  cell: IBufferCell,
  y: number,
  anchor: OscSpan,
): IBufferRange {
  const lineCount = bufferLines.length;
  let topRow = y;
  let topSpan = anchor;
  for (let step = 0; step < MAX_WRAP_SCAN_ROWS; step++) {
    const prevRow = topRow - 1;
    if (prevRow < 1) break;
    const prevLine = bufferLines.get(prevRow - 1);
    const currentLine = bufferLines.get(topRow - 1);
    if (
      !prevLine ||
      !currentLine ||
      typeof prevLine.loadCell !== "function" ||
      typeof currentLine.loadCell !== "function"
    ) {
      break;
    }
    const prevSpans = readOscSpansOnLine(prevLine, anchor.uri, oscLinkService, cell);
    const match = findMatchingSpan(prevSpans, topSpan, currentLine, "up");
    if (!match) break;
    topRow = prevRow;
    topSpan = match;
  }

  let bottomRow = y;
  let bottomSpan = anchor;
  for (let step = 0; step < MAX_WRAP_SCAN_ROWS; step++) {
    const nextRow = bottomRow + 1;
    if (nextRow > lineCount) break;
    const nextLine = bufferLines.get(nextRow - 1);
    if (!nextLine || typeof nextLine.loadCell !== "function") break;
    const nextSpans = readOscSpansOnLine(nextLine, anchor.uri, oscLinkService, cell);
    const match = findMatchingSpan(nextSpans, bottomSpan, nextLine, "down");
    if (!match) break;
    bottomRow = nextRow;
    bottomSpan = match;
  }

  return {
    start: { x: topSpan.startX, y: topRow },
    end: { x: bottomSpan.endX, y: bottomRow },
  };
}

function resolveOscLinkAtCell(
  term: Terminal,
  col: number,
  bufferRow: number,
): ResolvedTerminalLink | null {
  const core = (term as unknown as { _core?: XtermCoreLike })._core;
  const oscLinkService = core?._oscLinkService;
  const bufferLines = core?._bufferService?.buffer?.lines;
  const getNullCell = term.buffer?.active?.getNullCell;
  if (
    !oscLinkService ||
    typeof oscLinkService.getLinkData !== "function" ||
    !bufferLines ||
    typeof bufferLines.get !== "function" ||
    typeof bufferLines.length !== "number" ||
    typeof getNullCell !== "function"
  ) {
    return null;
  }
  if (bufferRow < 1 || bufferRow > bufferLines.length) return null;
  const line = bufferLines.get(bufferRow - 1);
  if (!line || typeof line.loadCell !== "function") return null;

  const cell = term.buffer.active.getNullCell();
  if (!line.loadCell(col - 1, cell)) return null;
  const urlId = getExtendedUrlId(cell);
  if (urlId === 0) return null;

  const data = oscLinkService.getLinkData(urlId);
  if (!data?.uri) return null;
  const url = parseWebUrl(data.uri);
  if (!url) return null;

  const spans = readOscSpansOnLine(line, data.uri, oscLinkService, cell);
  const anchor = spans.find((span) => col >= span.startX && col <= span.endX);
  if (!anchor) return null;

  const range = expandOscSpanRange(bufferLines, oscLinkService, cell, bufferRow, anchor);
  return { url, range };
}

function attachOscLinkExpander(term: Terminal, fallbackHandler: ILinkHandler): (() => void) | null {
  const core = (term as unknown as { _core?: XtermCoreLike })._core;
  const oscProvider = core?._linkProviderService?.linkProviders?.[0];
  const oscLinkService = core?._oscLinkService;
  const bufferService = core?._bufferService;
  const initialLines = bufferService?.buffer?.lines;
  const getNullCell = term.buffer?.active?.getNullCell;

  if (
    !oscProvider ||
    typeof oscProvider.provideLinks !== "function" ||
    !oscLinkService ||
    typeof oscLinkService.getLinkData !== "function" ||
    !bufferService ||
    !initialLines ||
    typeof initialLines.length !== "number" ||
    typeof initialLines.get !== "function" ||
    typeof getNullCell !== "function"
  ) {
    return null;
  }

  const probeCell = term.buffer.active.getNullCell() as IBufferCell & {
    hasExtendedAttrs?: unknown;
    extended?: unknown;
  };
  if (
    !probeCell ||
    typeof probeCell.hasExtendedAttrs !== "function" ||
    typeof probeCell.extended !== "object" ||
    probeCell.extended === null ||
    !("urlId" in probeCell.extended)
  ) {
    return null;
  }

  const originalProvideLinks = oscProvider.provideLinks;
  const cell = probeCell;

  oscProvider.provideLinks = function wrappedProvideLinks(
    y: number,
    callback: (links: ILink[] | undefined) => void,
  ): void {
    originalProvideLinks.call(this, y, (links) => {
      if (!links || links.length === 0) {
        callback(links);
        return;
      }

      const bufferLines = bufferService.buffer?.lines;
      if (!bufferLines || typeof bufferLines.get !== "function" || typeof bufferLines.length !== "number") {
        callback(links);
        return;
      }

      const activeHandler = term.options.linkHandler ?? fallbackHandler;
      const lineCount = bufferLines.length;
      const expanded = links.map((item) => {
        if (y < 1 || y > lineCount) {
          return { ...item, decorations: { underline: false, pointerCursor: false } };
        }
        const line = bufferLines.get(y - 1);
        if (!line || typeof line.loadCell !== "function") {
          return { ...item, decorations: { underline: false, pointerCursor: false } };
        }
        const rowSpans = readOscSpansOnLine(line, item.text, oscLinkService, cell);
        const anchor = rowSpans.find(
          (span) => span.startX === item.range.start.x && span.endX === item.range.end.x,
        );
        if (!anchor) {
          return { ...item, decorations: { underline: false, pointerCursor: false } };
        }

        const range = expandOscSpanRange(bufferLines, oscLinkService, cell, y, anchor);
        return {
          ...item,
          range,
          decorations: { underline: false, pointerCursor: false },
          activate: (event: MouseEvent, text: string) => activeHandler.activate(event, text, range),
          hover: activeHandler.hover
            ? (event: MouseEvent, text: string) => activeHandler.hover!(event, text, range)
            : undefined,
          leave: activeHandler.leave
            ? (event: MouseEvent, text: string) => activeHandler.leave!(event, text, range)
            : undefined,
        };
      });

      callback(expanded);
    });
  };

  return () => {
    oscProvider.provideLinks = originalProvideLinks;
  };
}

function getTerminalScreenElement(term: Terminal): HTMLElement | null {
  const core = (term as unknown as { _core?: XtermCoreLike })._core;
  if (core?.screenElement) return core.screenElement;
  const el = term.element;
  if (!el) return null;
  if (typeof el.querySelector === "function") {
    return el.querySelector<HTMLElement>(".xterm-screen") ?? el;
  }
  return el;
}

function getTerminalCellMetrics(term: Terminal): {
  screen: HTMLElement;
  rect: { left: number; top: number; width: number; height: number };
  cellWidth: number;
  cellHeight: number;
  cols: number;
  rows: number;
  viewportY: number;
} | null {
  const screen = getTerminalScreenElement(term);
  if (!screen || typeof screen.getBoundingClientRect !== "function") return null;
  const rect = screen.getBoundingClientRect();
  const cols = term.cols || 0;
  const rows = term.rows || 0;
  if (cols <= 0 || rows <= 0) return null;

  const core = (term as unknown as { _core?: XtermCoreLike })._core;
  const cssCell = core?._renderService?.dimensions?.css?.cell;
  const cellWidth =
    cssCell?.width && cssCell.width > 0
      ? cssCell.width
      : rect.width > 0
        ? rect.width / cols
        : 0;
  const cellHeight =
    cssCell?.height && cssCell.height > 0
      ? cssCell.height
      : rect.height > 0
        ? rect.height / rows
        : 0;
  if (cellWidth <= 0 || cellHeight <= 0) return null;

  const viewportY =
    typeof term.buffer?.active?.viewportY === "number"
      ? term.buffer.active.viewportY
      : (core?._bufferService?.buffer?.ydisp ?? 0);

  return { screen, rect, cellWidth, cellHeight, cols, rows, viewportY };
}

function toggleClass(el: HTMLElement | null | undefined, className: string, enabled: boolean): void {
  if (!el) return;
  if (el.classList && typeof el.classList.toggle === "function") {
    el.classList.toggle(className, enabled);
    return;
  }
  const current = (el.className || "").split(/\s+/).filter(Boolean);
  const has = current.includes(className);
  if (enabled && !has) {
    el.className = [...current, className].join(" ");
  } else if (!enabled && has) {
    el.className = current.filter((token) => token !== className).join(" ");
  }
}

export function createTerminalLinkController(): TerminalLinkController {
  let term: Terminal | null = null;
  let disposed = false;
  let pointerResetTimer: ReturnType<typeof setTimeout> | null = null;
  let clickFlashTimer: ReturnType<typeof setTimeout> | null = null;
  let tooltip: HTMLDivElement | null = null;
  let tooltipUrlEl: HTMLSpanElement | null = null;
  let tooltipHintEl: HTMLSpanElement | null = null;
  let highlightLayer: HTMLDivElement | null = null;
  let pointerState: PointerState | null = null;
  let activeCmdPress: ActiveCmdPress | null = null;
  let hoveredLink: ResolvedTerminalLink | null = null;
  let lastHoveredCell: { col: number; bufferRow: number; viewportY: number } | null = null;
  let lastPointer: { clientX: number; clientY: number } | null = null;
  let metaHeld = false;
  let lastHandledMouseUpEvent: MouseEvent | null = null;
  let windowDragCleanup: (() => void) | null = null;
  let elementListenersCleanup: (() => void) | null = null;
  let windowKeyListenersCleanup: (() => void) | null = null;
  let restoreOscProvider: (() => void) | null = null;
  const disposables: Array<{ dispose(): void }> = [];

  function clearPointerResetTimer() {
    if (pointerResetTimer !== null) {
      clearTimeout(pointerResetTimer);
      pointerResetTimer = null;
    }
  }

  function clearClickFlashTimer() {
    if (clickFlashTimer !== null) {
      clearTimeout(clickFlashTimer);
      clickFlashTimer = null;
    }
  }

  function detachWindowDragListeners() {
    windowDragCleanup?.();
    windowDragCleanup = null;
  }

  function clearHighlightOverlay() {
    if (!highlightLayer) return;
    if (typeof highlightLayer.replaceChildren === "function") {
      highlightLayer.replaceChildren();
    } else {
      highlightLayer.textContent = "";
      const children = (highlightLayer as unknown as { children?: Array<{ remove?: () => void }> }).children;
      if (Array.isArray(children)) {
        for (const child of [...children]) child.remove?.();
      }
    }
    highlightLayer.style.display = "none";
  }

  function ensureHighlightLayer(screen: HTMLElement): HTMLDivElement {
    if (highlightLayer && highlightLayer.parentElement === screen) return highlightLayer;
    if (!highlightLayer) {
      highlightLayer = document.createElement("div");
      highlightLayer.className = "helm-terminal-link-highlight-layer";
      highlightLayer.setAttribute("aria-hidden", "true");
      highlightLayer.style.position = "absolute";
      highlightLayer.style.inset = "0";
      highlightLayer.style.pointerEvents = "none";
      highlightLayer.style.zIndex = "6";
      highlightLayer.style.display = "none";
    }
    screen.appendChild(highlightLayer);
    return highlightLayer;
  }

  function renderHighlightRange(range: IBufferRange, active = false) {
    if (disposed || !term) return;
    const metrics = getTerminalCellMetrics(term);
    if (!metrics) {
      clearHighlightOverlay();
      return;
    }
    const { screen, cellWidth, cellHeight, cols, rows, viewportY } = metrics;
    const firstVisibleRow = Math.max(range.start.y, viewportY + 1);
    const lastVisibleRow = Math.min(range.end.y, viewportY + rows);
    if (firstVisibleRow > lastVisibleRow) {
      clearHighlightOverlay();
      return;
    }

    const layer = ensureHighlightLayer(screen);
    clearHighlightOverlay();
    layer.style.display = "block";

    for (let row = firstVisibleRow; row <= lastVisibleRow; row++) {
      const startCol = Math.max(1, row === range.start.y ? range.start.x : 1);
      const endCol = Math.min(cols, row === range.end.y ? range.end.x : cols);
      if (endCol < startCol) continue;

      const box = document.createElement("div");
      box.className = active
        ? "helm-terminal-link-highlight is-active"
        : "helm-terminal-link-highlight";
      box.style.position = "absolute";
      box.style.left = `${(startCol - 1) * cellWidth}px`;
      box.style.top = `${(row - viewportY - 1) * cellHeight}px`;
      box.style.width = `${(endCol - startCol + 1) * cellWidth}px`;
      box.style.height = `${cellHeight}px`;
      layer.appendChild(box);
    }
  }

  function hideTooltip() {
    if (!tooltip) return;
    tooltip.style.display = "none";
    if (tooltipUrlEl) tooltipUrlEl.textContent = "";
    else tooltip.textContent = "";
  }

  function ensureTooltip(host: HTMLElement): HTMLDivElement {
    if (tooltip && tooltip.parentElement === host) return tooltip;
    if (!tooltip) {
      tooltip = document.createElement("div");
      tooltip.className = "xterm-hover";
      tooltip.setAttribute("aria-hidden", "true");
      tooltip.style.position = "absolute";
      tooltip.style.pointerEvents = "none";
      tooltip.style.zIndex = "20";
      tooltip.style.display = "none";

      tooltipUrlEl = document.createElement("span");
      tooltipUrlEl.className = "helm-terminal-hover-url";
      tooltipHintEl = document.createElement("span");
      tooltipHintEl.className = "helm-terminal-hover-hint";
      tooltip.appendChild(tooltipUrlEl);
      tooltip.appendChild(tooltipHintEl);
    }
    host.appendChild(tooltip);
    return tooltip;
  }

  function showTooltip(clientX: number, clientY: number, rawUri: string) {
    if (disposed || !term?.element) return;
    const url = parseWebUrl(rawUri);
    if (!url) {
      hideTooltip();
      return;
    }
    const el = ensureTooltip(term.element);
    if (tooltipUrlEl && tooltipHintEl) {
      tooltipUrlEl.textContent = url;
      tooltipHintEl.textContent = msg("⌘ 点击打开");
    } else {
      el.textContent = url;
    }
    el.style.left = "4px";
    el.style.top = "4px";
    el.style.display = "flex";

    const rect = term.element.getBoundingClientRect();
    const tipWidth = el.offsetWidth || 0;
    const tipHeight = el.offsetHeight || 0;
    const relX = clientX - rect.left;
    const relY = clientY - rect.top;
    const maxLeft = Math.max(4, rect.width - tipWidth - 4);
    const maxTop = Math.max(4, rect.height - tipHeight - 4);
    const preferBelow = relY + 14;
    const top =
      preferBelow + tipHeight <= rect.height - 4
        ? preferBelow
        : Math.max(4, relY - tipHeight - 10);
    el.style.left = `${Math.min(Math.max(4, relX), maxLeft)}px`;
    el.style.top = `${Math.min(Math.max(4, top), maxTop)}px`;
  }

  function setPointerCursor(enabled: boolean) {
    toggleClass(term?.element, "helm-terminal-link-pointer", enabled);
  }

  function clearHoverVisuals() {
    hoveredLink = null;
    lastHoveredCell = null;
    clearClickFlashTimer();
    clearHighlightOverlay();
    hideTooltip();
    setPointerCursor(false);
  }

  function isScrollbarEvent(event: Event): boolean {
    const target = event.target as { closest?: (sel: string) => unknown } | null;
    return Boolean(target && typeof target.closest === "function" && target.closest(".scrollbar"));
  }

  function resolvePointerCell(clientX: number, clientY: number): { col: number; bufferRow: number; viewportY: number; cols: number } | null {
    if (disposed || !term) return null;
    const metrics = getTerminalCellMetrics(term);
    if (!metrics) return null;
    const { rect, cellWidth, cellHeight, cols, rows, viewportY } = metrics;
    const relX = clientX - rect.left;
    const relY = clientY - rect.top;
    if (relX < 0 || relY < 0 || relX >= cols * cellWidth || relY >= rows * cellHeight) {
      return null;
    }
    const col = Math.min(cols, Math.floor(relX / cellWidth) + 1);
    const viewportRow = Math.min(rows, Math.floor(relY / cellHeight) + 1);
    return { col, bufferRow: viewportRow + viewportY, viewportY, cols };
  }

  function resolveLinkAtCell(col: number, bufferRow: number, cols: number): ResolvedTerminalLink | null {
    if (disposed || !term) return null;
    const oscHit = resolveOscLinkAtCell(term, col, bufferRow);
    if (oscHit) return oscHit;

    const textLinks = readBufferLinksInLine(term, bufferRow, linkHandler);
    if (!textLinks) return null;
    for (const candidate of textLinks) {
      if (isCellInRange(col, bufferRow, candidate.range, cols)) {
        const url = parseWebUrl(candidate.text);
        if (url) return { url, range: candidate.range };
      }
    }
    return null;
  }

  function resolveLinkAtPointer(clientX: number, clientY: number): ResolvedTerminalLink | null {
    const cell = resolvePointerCell(clientX, clientY);
    if (!cell) return null;
    return resolveLinkAtCell(cell.col, cell.bufferRow, cell.cols);
  }

  function syncCmdHoverVisuals(forceResolve = false) {
    if (disposed || !term) return;
    if (activeCmdPress) return;
    if (!metaHeld || !lastPointer) {
      clearHoverVisuals();
      return;
    }
    const el = term.element as (HTMLElement & { isConnected?: boolean }) | undefined;
    if (el && el.isConnected === false) {
      clearHoverVisuals();
      return;
    }

    const cell = resolvePointerCell(lastPointer.clientX, lastPointer.clientY);
    if (!cell) {
      clearHoverVisuals();
      return;
    }

    const sameCell =
      !forceResolve &&
      lastHoveredCell !== null &&
      lastHoveredCell.col === cell.col &&
      lastHoveredCell.bufferRow === cell.bufferRow &&
      lastHoveredCell.viewportY === cell.viewportY;
    if (sameCell) {
      if (hoveredLink) {
        showTooltip(lastPointer.clientX, lastPointer.clientY, hoveredLink.url);
      }
      return;
    }

    lastHoveredCell = { col: cell.col, bufferRow: cell.bufferRow, viewportY: cell.viewportY };
    const hit = resolveLinkAtCell(cell.col, cell.bufferRow, cell.cols);
    if (!hit) {
      hoveredLink = null;
      clearClickFlashTimer();
      clearHighlightOverlay();
      hideTooltip();
      setPointerCursor(false);
      return;
    }

    const changed = !hoveredLink || hoveredLink.url !== hit.url || !rangesEqual(hoveredLink.range, hit.range);
    hoveredLink = hit;
    setPointerCursor(true);
    if (changed || highlightLayer?.style.display !== "block") {
      renderHighlightRange(hit.range, false);
    }
    showTooltip(lastPointer.clientX, lastPointer.clientY, hit.url);
  }

  function flashLinkActivation(hit: ResolvedTerminalLink) {
    clearClickFlashTimer();
    hoveredLink = hit;
    renderHighlightRange(hit.range, true);
    clickFlashTimer = setTimeout(() => {
      clickFlashTimer = null;
      if (disposed) return;
      if (metaHeld && lastPointer) {
        syncCmdHoverVisuals(true);
      } else {
        clearHoverVisuals();
      }
    }, CLICK_FLASH_MS);
  }

  const linkHandler: ILinkHandler = {
    allowNonHttpProtocols: false,
    activate(event: MouseEvent, text: string) {
      if (disposed || !term) return;
      if (event === lastHandledMouseUpEvent) {
        lastHandledMouseUpEvent = null;
        return;
      }
      if (event.button !== 0 || !isLinkModifier(event)) {
        return;
      }
      const dragDistance = pointerState?.maxDistance ?? 0;
      if (dragDistance > MAX_CLICK_MOVE_PX) return;
      void openTerminalLink(text);
    },
    // Visual highlight, pointer cursor, and tooltip are owned solely by syncCmdHoverVisuals()
    // to prevent dual-owner flicker against xterm Linkifier render ticks.
    hover() {},
    leave() {},
  };

  function handleMouseMove(event: MouseEvent) {
    if (disposed || !term) return;
    if (isScrollbarEvent(event)) {
      lastPointer = null;
      clearHoverVisuals();
      return;
    }
    lastPointer = { clientX: event.clientX, clientY: event.clientY };
    metaHeld = isLinkModifier(event);
    syncCmdHoverVisuals();
  }

  function handleMouseLeave() {
    lastPointer = null;
    if (!activeCmdPress && clickFlashTimer === null) {
      clearHoverVisuals();
    }
  }

  function handleWindowKeyDown(event: KeyboardEvent) {
    if (disposed || !term) return;
    const nextMeta = isLinkModifier(event);
    if (nextMeta === metaHeld) return;
    metaHeld = nextMeta;
    syncCmdHoverVisuals(true);
  }

  function handleWindowKeyUp(event: KeyboardEvent) {
    if (disposed || !term) return;
    const nextMeta = event.key === "Meta" && !event.metaKey ? false : isLinkModifier(event);
    if (nextMeta === metaHeld) return;
    metaHeld = nextMeta;
    syncCmdHoverVisuals(true);
  }

  function handleWindowBlur() {
    metaHeld = false;
    lastPointer = null;
    activeCmdPress = null;
    detachWindowDragListeners();
    clearPointerResetTimer();
    pointerState = null;
    clearHoverVisuals();
  }

  function handleMouseDownCapture(event: MouseEvent) {
    if (isScrollbarEvent(event)) return;
    clearPointerResetTimer();
    detachWindowDragListeners();
    activeCmdPress = null;

    const state: PointerState = {
      x: event.clientX,
      y: event.clientY,
      button: event.button,
      maxDistance: 0,
    };
    pointerState = state;

    if (event.button !== 0) return;

    const cmdActive = isLinkModifier(event);
    metaHeld = cmdActive;
    lastPointer = { clientX: event.clientX, clientY: event.clientY };

    // Cmd+click on a link: intercept in capture phase so xterm SelectionService and TUI mouse
    // reporting never create a micro-jitter selection or swallow the first click.
    if (cmdActive) {
      const hit = resolveLinkAtPointer(event.clientX, event.clientY);
      if (hit) {
        event.preventDefault?.();
        event.stopPropagation?.();

        const press: ActiveCmdPress = {
          url: hit.url,
          range: hit.range,
          startX: event.clientX,
          startY: event.clientY,
          maxDistance: 0,
        };
        activeCmdPress = press;
        hoveredLink = hit;
        setPointerCursor(true);
        renderHighlightRange(hit.range, true);
        showTooltip(event.clientX, event.clientY, hit.url);

        const onCmdMove = (moveEvent: MouseEvent) => {
          lastPointer = { clientX: moveEvent.clientX, clientY: moveEvent.clientY };
          const distance = Math.hypot(
            moveEvent.clientX - press.startX,
            moveEvent.clientY - press.startY,
          );
          if (distance > press.maxDistance) press.maxDistance = distance;
          if (distance > state.maxDistance) state.maxDistance = distance;
          if (press.maxDistance > MAX_CLICK_MOVE_PX) {
            renderHighlightRange(hit.range, false);
          }
        };
        const onCmdUp = (upEvent: MouseEvent) => {
          if (upEvent.button !== 0) return;
          detachWindowDragListeners();
          clearPointerResetTimer();
          activeCmdPress = null;
          pointerResetTimer = setTimeout(() => {
            pointerResetTimer = null;
            if (pointerState === state) pointerState = null;
          }, 0);

          if (press.maxDistance <= MAX_CLICK_MOVE_PX) {
            lastHandledMouseUpEvent = upEvent;
            flashLinkActivation({ url: press.url, range: press.range });
            void openTerminalLink(press.url);
            return;
          }
          syncCmdHoverVisuals(true);
        };
        const onCmdBlur = () => {
          detachWindowDragListeners();
          clearPointerResetTimer();
          activeCmdPress = null;
          if (pointerState === state) pointerState = null;
          clearHoverVisuals();
        };
        window.addEventListener("mousemove", onCmdMove, true);
        window.addEventListener("mouseup", onCmdUp, true);
        window.addEventListener("blur", onCmdBlur);
        windowDragCleanup = () => {
          window.removeEventListener("mousemove", onCmdMove, true);
          window.removeEventListener("mouseup", onCmdUp, true);
          window.removeEventListener("blur", onCmdBlur);
        };
        return;
      }
    }

    hideTooltip();

    const onMove = (moveEvent: MouseEvent) => {
      const distance = Math.hypot(moveEvent.clientX - state.x, moveEvent.clientY - state.y);
      if (distance > state.maxDistance) state.maxDistance = distance;
    };
    const onMouseUp = () => {
      detachWindowDragListeners();
      clearPointerResetTimer();
      pointerResetTimer = setTimeout(() => {
        pointerResetTimer = null;
        if (pointerState === state) pointerState = null;
      }, 0);
    };
    const onBlur = () => {
      detachWindowDragListeners();
      clearPointerResetTimer();
      if (pointerState === state) pointerState = null;
    };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("blur", onBlur);
    windowDragCleanup = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }

  function attachWindowKeyListeners() {
    if (windowKeyListenersCleanup || disposed) return;
    window.addEventListener("keydown", handleWindowKeyDown, true);
    window.addEventListener("keyup", handleWindowKeyUp, true);
    window.addEventListener("blur", handleWindowBlur);
    windowKeyListenersCleanup = () => {
      window.removeEventListener("keydown", handleWindowKeyDown, true);
      window.removeEventListener("keyup", handleWindowKeyUp, true);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }

  function detachWindowKeyListeners() {
    windowKeyListenersCleanup?.();
    windowKeyListenersCleanup = null;
  }

  function attach(nextTerm: Terminal) {
    if (disposed || term === nextTerm) return;
    term = nextTerm;

    const element = nextTerm.element;
    if (element) {
      element.addEventListener("mousedown", handleMouseDownCapture, true);
      element.addEventListener("mousemove", handleMouseMove);
      element.addEventListener("mouseleave", handleMouseLeave);
      elementListenersCleanup = () => {
        element.removeEventListener("mousedown", handleMouseDownCapture, true);
        element.removeEventListener("mousemove", handleMouseMove);
        element.removeEventListener("mouseleave", handleMouseLeave);
      };
    }

    attachWindowKeyListeners();

    const provider: ILinkProvider = {
      provideLinks(bufferLineNumber, callback) {
        callback(readBufferLinksInLine(nextTerm, bufferLineNumber, linkHandler));
      },
    };
    disposables.push(nextTerm.registerLinkProvider(provider));
    disposables.push(
      nextTerm.onScroll(() => {
        if (metaHeld && lastPointer) {
          syncCmdHoverVisuals(true);
        } else {
          clearHoverVisuals();
        }
      }),
    );
    disposables.push(
      nextTerm.onResize(() => {
        if (metaHeld && lastPointer) {
          syncCmdHoverVisuals(true);
        } else {
          clearHoverVisuals();
        }
      }),
    );
    if (typeof nextTerm.onRender === "function") {
      disposables.push(
        nextTerm.onRender(() => {
          if (metaHeld && lastPointer && !activeCmdPress && clickFlashTimer === null) {
            syncCmdHoverVisuals(true);
          }
        }),
      );
    }

    restoreOscProvider = attachOscLinkExpander(nextTerm, linkHandler);
  }

  function onAttach() {
    if (disposed || !term) return;
    attachWindowKeyListeners();
  }

  function onDetach() {
    clearPointerResetTimer();
    clearClickFlashTimer();
    detachWindowDragListeners();
    detachWindowKeyListeners();
    activeCmdPress = null;
    pointerState = null;
    lastPointer = null;
    metaHeld = false;
    lastHandledMouseUpEvent = null;
    clearHoverVisuals();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    onDetach();
    elementListenersCleanup?.();
    elementListenersCleanup = null;
    restoreOscProvider?.();
    restoreOscProvider = null;
    for (const disposable of disposables.splice(0)) {
      disposable.dispose();
    }
    highlightLayer?.remove();
    highlightLayer = null;
    tooltip?.remove();
    tooltip = null;
    tooltipUrlEl = null;
    tooltipHintEl = null;
    term = null;
  }

  return { linkHandler, attach, onAttach, onDetach, dispose };
}
