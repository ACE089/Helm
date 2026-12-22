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

const MAX_CLICK_MOVE_PX = 4;
const PLAIN_CLICK_DELAY_MS = 240;
const MAX_WRAP_SCAN_ROWS = 32;
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'"`>。\uff0c\u3001\uff1b\uff1a\uff01\uff1f\u300b\u3011\u300d\u300f\u201d\u2019\uff09]$/;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

export interface TerminalLinkController {
  /** Pass to `new Terminal({ linkHandler: links.linkHandler, ... })`. */
  linkHandler: ILinkHandler;
  /** Call right after `term.open(host)` to attach click-guard, hover preview, multi-row OSC 8 range expansion, and soft-wrapped plain-text URL provider. */
  attach(term: Terminal): void;
  /** Call on React unmount (panel collapse/tab switch while screen stays cached): hides hover tooltip, cancels pending click timer, clears active drag listeners. */
  onDetach(): void;
  /** Call on permanent tab close before `term.dispose()`: cleans up everything and restores wrapped OscLinkProvider. */
  dispose(): void;
}

interface PointerState {
  x: number;
  y: number;
  button: number;
  hadSelection: boolean;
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

interface XtermCoreLike {
  _linkProviderService?: { linkProviders?: LinkProviderLike[] };
  _oscLinkService?: OscLinkServiceLike;
  _bufferService?: { buffer?: { lines?: BufferLinesLike } };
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
    const trimmed = trimMatchedUrl(match[0]);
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
    const limit = isFinalRow ? lineTrimmedLength(line) : line.length;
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
    const range: IBufferRange = { start, end };
    links.push({
      text: matched.url,
      range,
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
        if (y < 1 || y > lineCount) return item;
        const line = bufferLines.get(y - 1);
        if (!line || typeof line.loadCell !== "function") return item;
        const rowSpans = readOscSpansOnLine(line, item.text, oscLinkService, cell);
        const anchor = rowSpans.find(
          (span) => span.startX === item.range.start.x && span.endX === item.range.end.x,
        );
        if (!anchor) return item;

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
          const prevSpans = readOscSpansOnLine(prevLine, item.text, oscLinkService, cell);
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
          const nextSpans = readOscSpansOnLine(nextLine, item.text, oscLinkService, cell);
          const match = findMatchingSpan(nextSpans, bottomSpan, nextLine, "down");
          if (!match) break;
          bottomRow = nextRow;
          bottomSpan = match;
        }

        if (topRow === y && bottomRow === y) return item;
        const range: IBufferRange = {
          start: { x: topSpan.startX, y: topRow },
          end: { x: bottomSpan.endX, y: bottomRow },
        };
        return {
          ...item,
          range,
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

export function createTerminalLinkController(): TerminalLinkController {
  let term: Terminal | null = null;
  let disposed = false;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerResetTimer: ReturnType<typeof setTimeout> | null = null;
  let tooltip: HTMLDivElement | null = null;
  let pointerState: PointerState | null = null;
  let windowDragCleanup: (() => void) | null = null;
  let elementMouseDownCleanup: (() => void) | null = null;
  let restoreOscProvider: (() => void) | null = null;
  const disposables: Array<{ dispose(): void }> = [];

  function clearPendingClick() {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  }

  function clearPointerResetTimer() {
    if (pointerResetTimer !== null) {
      clearTimeout(pointerResetTimer);
      pointerResetTimer = null;
    }
  }

  function detachWindowDragListeners() {
    windowDragCleanup?.();
    windowDragCleanup = null;
  }

  function hideTooltip() {
    if (!tooltip) return;
    tooltip.style.display = "none";
    tooltip.textContent = "";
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
    }
    host.appendChild(tooltip);
    return tooltip;
  }

  function showTooltip(event: MouseEvent, rawUri: string) {
    if (disposed || !term?.element) return;
    const url = parseWebUrl(rawUri);
    if (!url) {
      hideTooltip();
      return;
    }
    const el = ensureTooltip(term.element);
    el.textContent = url;
    el.style.left = "4px";
    el.style.top = "4px";
    el.style.display = "block";

    const rect = term.element.getBoundingClientRect();
    const tipWidth = el.offsetWidth || 0;
    const tipHeight = el.offsetHeight || 0;
    const relX = event.clientX - rect.left;
    const relY = event.clientY - rect.top;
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

  const linkHandler: ILinkHandler = {
    allowNonHttpProtocols: false,
    activate(event: MouseEvent, text: string) {
      if (disposed || !term) return;
      if (event.button !== 0 || event.detail > 1 || event.altKey || event.shiftKey || event.ctrlKey) {
        return;
      }
      const dragDistance = pointerState?.maxDistance ?? 0;
      const hadSelection = pointerState?.hadSelection ?? false;
      if (dragDistance > MAX_CLICK_MOVE_PX || term.hasSelection()) return;

      clearPendingClick();
      if (event.metaKey) {
        void openTerminalLink(text);
        return;
      }
      if (hadSelection) return;

      const snapshot = text;
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (disposed || !term || term.hasSelection()) return;
        void openTerminalLink(snapshot);
      }, PLAIN_CLICK_DELAY_MS);
    },
    hover(event: MouseEvent, text: string) {
      showTooltip(event, text);
    },
    leave() {
      hideTooltip();
    },
  };

  function handleMouseDownCapture(event: MouseEvent) {
    clearPendingClick();
    clearPointerResetTimer();
    hideTooltip();
    detachWindowDragListeners();

    const state: PointerState = {
      x: event.clientX,
      y: event.clientY,
      button: event.button,
      hadSelection: term?.hasSelection() ?? false,
      maxDistance: 0,
    };
    pointerState = state;

    if (event.button !== 0) return;

    const onMove = (moveEvent: MouseEvent) => {
      const distance = Math.hypot(moveEvent.clientX - state.x, moveEvent.clientY - state.y);
      if (distance > state.maxDistance) state.maxDistance = distance;
      if (state.maxDistance > MAX_CLICK_MOVE_PX) clearPendingClick();
    };
    const onMouseUp = () => {
      detachWindowDragListeners();
      clearPointerResetTimer();
      // Macrotask runs after all capture+bubble mouseup listeners (including native WKWebView microtask checkpoints).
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

  function attach(nextTerm: Terminal) {
    if (disposed || term === nextTerm) return;
    term = nextTerm;

    const element = nextTerm.element;
    if (element) {
      element.addEventListener("mousedown", handleMouseDownCapture, true);
      elementMouseDownCleanup = () => {
        element.removeEventListener("mousedown", handleMouseDownCapture, true);
      };
    }

    const provider: ILinkProvider = {
      provideLinks(bufferLineNumber, callback) {
        callback(readBufferLinksInLine(nextTerm, bufferLineNumber, linkHandler));
      },
    };
    disposables.push(nextTerm.registerLinkProvider(provider));
    disposables.push(
      nextTerm.onSelectionChange(() => {
        if (nextTerm.hasSelection()) clearPendingClick();
      }),
    );
    disposables.push(nextTerm.onScroll(() => hideTooltip()));
    disposables.push(nextTerm.onResize(() => hideTooltip()));

    restoreOscProvider = attachOscLinkExpander(nextTerm, linkHandler);
  }

  function onDetach() {
    clearPendingClick();
    clearPointerResetTimer();
    hideTooltip();
    detachWindowDragListeners();
    pointerState = null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    onDetach();
    elementMouseDownCleanup?.();
    elementMouseDownCleanup = null;
    restoreOscProvider?.();
    restoreOscProvider = null;
    for (const disposable of disposables.splice(0)) {
      disposable.dispose();
    }
    tooltip?.remove();
    tooltip = null;
    term = null;
  }

  return { linkHandler, attach, onDetach, dispose };
}
