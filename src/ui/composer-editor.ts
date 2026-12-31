import {
  attachmentDisplayLabel,
  removeMentionSegments,
  type AttachmentItem,
  type AttachmentKind,
  type DraftSegment,
} from "../chat/composer-model";
import type { ComposerCaretPosition } from "../chat/composer-undo";

export const COMPOSER_DRAFT_CLIPBOARD_MIME = "application/x-helm-draft";

export interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const MAX_PASTE_TEXT_CACHE = 200;
const FAST_PLAIN_TEXT_INSERT_CHARS = 4000;
const FAST_PLAIN_TEXT_INSERT_NEWLINES = 40;

const pasteTextCache = new Map<string, string>();

export function registerPasteText(id: string, text: string): void {
  if (!id || !text) return;
  if (pasteTextCache.has(id)) {
    pasteTextCache.delete(id);
  } else if (pasteTextCache.size >= MAX_PASTE_TEXT_CACHE) {
    const oldest = pasteTextCache.keys().next().value;
    if (oldest !== undefined) pasteTextCache.delete(oldest);
  }
  pasteTextCache.set(id, text);
}

export function resolvePasteText(id: string): string | undefined {
  const value = pasteTextCache.get(id);
  if (value !== undefined) {
    // Refresh LRU recency on lookup so actively edited chips are never evicted early.
    pasteTextCache.delete(id);
    pasteTextCache.set(id, value);
  }
  return value;
}

export function clearPasteTextCacheForTest(): void {
  pasteTextCache.clear();
}

export function normalizePastedText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function isHistoryInputType(inputType: string | null | undefined): boolean {
  return inputType === "historyUndo" || inputType === "historyRedo";
}

export function isUndoShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
}): boolean {
  if (event.altKey || event.shiftKey) return false;
  const key = event.key.toLowerCase();
  return key === "z" && ((event.metaKey && !event.ctrlKey) || (event.ctrlKey && !event.metaKey));
}

export function isRedoShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
}): boolean {
  if (event.altKey) return false;
  const key = event.key.toLowerCase();
  if (event.metaKey && !event.ctrlKey) {
    return key === "z" && Boolean(event.shiftKey);
  }
  if (event.ctrlKey && !event.metaKey) {
    return (key === "z" && Boolean(event.shiftKey)) || (key === "y" && !event.shiftKey);
  }
  return false;
}

export function isUndoRedoShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): boolean {
  if (event.altKey) return false;
  const key = event.key.toLowerCase();
  if (event.metaKey && !event.ctrlKey) {
    return key === "z";
  }
  if (event.ctrlKey && !event.metaKey) {
    return key === "z" || key === "y";
  }
  return false;
}

export function isMentionChipNode(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== ELEMENT_NODE) return false;
  const el = node as HTMLElement;
  return Boolean(el.classList?.contains("mention-chip") || el.dataset?.attachmentId);
}

export function isQuoteChipNode(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== ELEMENT_NODE) return false;
  const el = node as HTMLElement;
  return Boolean(el.classList?.contains("quote-chip") || el.dataset?.quoteId);
}

export function isPasteChipNode(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== ELEMENT_NODE) return false;
  const el = node as HTMLElement;
  return Boolean(el.classList?.contains("paste-chip") || el.dataset?.pasteId);
}

export function isCodeRefChipNode(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== ELEMENT_NODE) return false;
  const el = node as HTMLElement;
  return Boolean(el.classList?.contains("code-ref-chip") || el.dataset?.codeRefId);
}

export function isInlineChipNode(node: Node | null | undefined): boolean {
  return (
    isMentionChipNode(node) ||
    isQuoteChipNode(node) ||
    isPasteChipNode(node) ||
    isCodeRefChipNode(node)
  );
}

export const INLINE_CHIP_SELECTOR = ".mention-chip, .quote-chip, .paste-chip, .code-ref-chip";

function isBlockElement(el: HTMLElement): boolean {
  return el.nodeName === "DIV" || el.nodeName === "P";
}

function isMeaningfulNode(node: Node): boolean {
  if (node.nodeType === TEXT_NODE) {
    return (node.textContent ?? "").replace(/\u200B/g, "").length > 0;
  }
  return node.nodeType === ELEMENT_NODE;
}

function hasMeaningfulNodesAfter(root: HTMLElement, node: Node): boolean {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    let sibling = cur.nextSibling;
    while (sibling) {
      if (isMeaningfulNode(sibling)) return true;
      sibling = sibling.nextSibling;
    }
    cur = cur.parentNode;
  }
  return false;
}

function isTrailingSentinelBr(
  root: HTMLElement,
  parent: Node,
  index: number,
  precedingEndedWithNewline: boolean,
  hasFollowingMeaningful?: boolean,
): boolean {
  const br = parent.childNodes[index];
  if (!br) return false;
  const hasAfter =
    hasFollowingMeaningful !== undefined
      ? hasFollowingMeaningful
      : hasMeaningfulNodesAfter(root, br);
  if (hasAfter) return false;

  const children = parent.childNodes;
  if (parent !== root && children.length === 1) return true;
  if (parent === root && children.length === 1) return true;

  const prev = index > 0 ? children[index - 1] : null;
  if (prev && prev.nodeName === "BR") return true;
  if (prev && prev.nodeType === TEXT_NODE) return true;
  if (isInlineChipNode(prev)) return true;
  if (precedingEndedWithNewline) return true;
  return false;
}

export function parseDomToSegments(
  root: HTMLElement,
  fallbackSegments?: readonly DraftSegment[],
): DraftSegment[] {
  const raw: DraftSegment[] = [];
  let fallbackPasteById: Map<string, string> | null = null;
  const resolveFallbackPaste = (id: string): string | undefined => {
    if (!id || !fallbackSegments?.length) return undefined;
    if (!fallbackPasteById) {
      fallbackPasteById = new Map();
      for (const seg of fallbackSegments) {
        if (seg.type === "paste" && seg.id && seg.text) {
          fallbackPasteById.set(seg.id, seg.text);
        }
      }
    }
    const text = fallbackPasteById.get(id);
    if (text) registerPasteText(id, text);
    return text;
  };

  const pushText = (text: string) => {
    if (!text) return;
    const prev = raw[raw.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      raw.push({ type: "text", text });
    }
  };

  const endsWithNewline = (): boolean => {
    const last = raw[raw.length - 1];
    return Boolean(last && last.type === "text" && last.text.endsWith("\n"));
  };

  const walk = (container: Node, isRoot: boolean, hasFollowingAncestor: boolean) => {
    const children = container.childNodes;
    const len = children.length;
    if (len === 0) return;

    let lastMeaningfulIdx = -1;
    if (!hasFollowingAncestor) {
      for (let j = len - 1; j >= 0; j -= 1) {
        if (isMeaningfulNode(children[j])) {
          lastMeaningfulIdx = j;
          break;
        }
      }
    }

    for (let i = 0; i < len; i += 1) {
      const node = children[i];
      if (node.nodeType === TEXT_NODE) {
        const rawText = node.textContent ?? "";
        pushText(rawText.includes("\u200B") ? rawText.replace(/\u200B/g, "") : rawText);
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as HTMLElement;

      if (isMentionChipNode(el)) {
        raw.push({
          type: "mention",
          attachmentId: el.dataset.attachmentId || el.dataset.mentionId || "",
          label: el.dataset.label || el.textContent || "",
          ...(el.dataset.path ? { path: el.dataset.path } : {}),
          kind: (el.dataset.kind as AttachmentKind) || "file",
        });
        continue;
      }

      if (isQuoteChipNode(el)) {
        raw.push({
          type: "quote",
          id: el.dataset.quoteId || "",
          text: el.dataset.quoteText || "",
        });
        continue;
      }

      if (isPasteChipNode(el)) {
        const id = el.dataset.pasteId || "";
        const text =
          (id ? resolvePasteText(id) ?? resolveFallbackPaste(id) : undefined) ??
          el.dataset.pasteText ??
          "";
        if (text) {
          raw.push({
            type: "paste",
            id,
            text,
          });
        }
        continue;
      }

      if (isCodeRefChipNode(el)) {
        const id = el.dataset.codeRefId || "";
        const path = el.dataset.codeRefPath || "";
        const startLine = Number(el.dataset.codeRefStart || "0");
        const endLine = Number(el.dataset.codeRefEnd || el.dataset.codeRefStart || "0");
        if (path && Number.isSafeInteger(startLine) && startLine >= 1) {
          raw.push({
            type: "codeRef",
            id,
            path,
            startLine,
            endLine: Number.isSafeInteger(endLine) && endLine >= startLine ? endLine : startLine,
          });
        }
        continue;
      }

      const hasFollowing = hasFollowingAncestor || i < lastMeaningfulIdx;

      if (el.nodeName === "BR") {
        if (isTrailingSentinelBr(root, container, i, endsWithNewline(), hasFollowing)) {
          continue;
        }
        if (!isRoot && len === 1) {
          continue;
        }
        pushText("\n");
        continue;
      }

      if (isBlockElement(el)) {
        if (i > 0 || raw.length > 0) {
          pushText("\n");
        }
        walk(el, false, hasFollowing);
        continue;
      }

      walk(el, false, hasFollowing);
    }
  };

  walk(root, true, false);
  return raw.filter((seg) => seg.type !== "text" || seg.text.length > 0);
}

/**
 * Remove mention segments that suddenly reappeared (e.g. via native DOM undo) even though
 * their attachment was already removed from the tab and was not present before this edit.
 */
export function stripOrphanMentions(
  nextSegments: DraftSegment[],
  validAttachmentIds: ReadonlySet<string>,
  prevSegments: readonly DraftSegment[],
): { segments: DraftSegment[]; stripped: boolean } {
  const prevMentionIds = new Set<string>();
  for (const seg of prevSegments) {
    if (seg.type === "mention") prevMentionIds.add(seg.attachmentId);
  }

  let current = nextSegments;
  let stripped = false;
  const orphanIds = new Set<string>();
  for (const seg of nextSegments) {
    if (
      seg.type === "mention" &&
      !validAttachmentIds.has(seg.attachmentId) &&
      !prevMentionIds.has(seg.attachmentId)
    ) {
      orphanIds.add(seg.attachmentId);
    }
  }
  for (const id of orphanIds) {
    current = removeMentionSegments(current, id);
    stripped = true;
  }
  return { segments: current, stripped };
}

function selectionMatchesRange(sel: Selection, range: Range): boolean {
  if (sel.rangeCount !== 1) return false;
  const cur = sel.getRangeAt(0);
  return (
    cur.startContainer === range.startContainer &&
    cur.startOffset === range.startOffset &&
    cur.endContainer === range.endContainer &&
    cur.endOffset === range.endOffset
  );
}

export function applySelectionRange(sel: Selection | null, range: Range): void {
  if (!sel) return;
  if (selectionMatchesRange(sel, range)) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

function breakTypingCoalescing(
  editor: HTMLElement,
  range: Range,
  doc: Document,
  sel: Selection | null,
): void {
  if (
    !sel ||
    typeof doc.createRange !== "function" ||
    editor.childNodes.length === 0
  ) {
    return;
  }
  const probe = doc.createRange();
  if (typeof probe.collapse !== "function" || typeof probe.selectNodeContents !== "function") {
    return;
  }
  const atStart =
    range.startOffset === 0 &&
    (range.startContainer === editor || range.startContainer === editor.firstChild);
  if (atStart) {
    probe.selectNodeContents(editor);
    probe.collapse(false);
  } else {
    probe.setStart(editor, 0);
    probe.collapse(true);
  }
  if (selectionMatchesRange(sel, probe)) return;
  sel.removeAllRanges();
  sel.addRange(probe);
  sel.removeAllRanges();
  sel.addRange(range);
}

function shouldUseFastRangeInsert(text: string): boolean {
  if (text.length >= FAST_PLAIN_TEXT_INSERT_CHARS) return true;
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      newlines += 1;
      if (newlines >= FAST_PLAIN_TEXT_INSERT_NEWLINES) return true;
    }
  }
  return false;
}

export function insertPlainTextAtRange(
  editor: HTMLElement,
  range: Range,
  text: string,
  doc: Document = document,
  win: Window = window,
  options?: { separateUndoStep?: boolean },
): { usedNative: boolean; fallbackNode?: Text } {
  const separateUndoStep = options?.separateUndoStep ?? true;
  editor.focus();
  const sel = win.getSelection();
  applySelectionRange(sel, range);

  if (typeof doc.execCommand === "function" && !shouldUseFastRangeInsert(text)) {
    try {
      if (separateUndoStep) {
        breakTypingCoalescing(editor, range, doc, sel);
      }
      if (doc.execCommand("insertText", false, text)) {
        if (separateUndoStep && sel && sel.rangeCount > 0) {
          const cur = sel.getRangeAt(0);
          if (editor.contains(cur.startContainer)) {
            const after = typeof cur.cloneRange === "function" ? cur.cloneRange() : cur;
            breakTypingCoalescing(editor, after, doc, sel);
          }
        }
        return { usedNative: true };
      }
    } catch {
      // Fall back to direct Range insertion when execCommand is unavailable.
    }
  }

  range.deleteContents();
  const textNode = doc.createTextNode(text);
  range.insertNode(textNode);
  return { usedNative: false, fallbackNode: textNode };
}

function findEnclosingChip(editor: HTMLElement, node: Node | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== editor) {
    if (isInlineChipNode(cur)) {
      return cur as HTMLElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

/**
 * Insert an inline chip directly via DOM Range rather than `execCommand("insertHTML")`.
 * WebKit/WKWebView's `insertHTML` splits enclosing lines/blocks when inserting
 * `contenteditable="false"` `inline-flex` spans (causing unexpected line breaks).
 * Undo/redo is managed by `SmartUndoHistory`, so direct DOM insertion keeps chips
 * strictly inline and places the caret reliably right after the trailing space.
 */
function insertInlineChipDirect(
  editor: HTMLElement,
  range: Range,
  chipElement: HTMLSpanElement,
  doc: Document,
  win: Window,
): { usedNative: boolean; fallbackSpace?: Text } {
  editor.focus();
  const sel = win.getSelection?.() ?? null;
  applySelectionRange(sel, range);
  range.deleteContents();
  const space = doc.createTextNode(" ");
  const frag = doc.createDocumentFragment();
  frag.appendChild(chipElement);
  frag.appendChild(space);
  range.insertNode(frag);
  if (sel && typeof doc.createRange === "function") {
    const caret = doc.createRange();
    caret.setStart(space, space.length);
    caret.collapse(true);
    applySelectionRange(sel, caret);
  }
  return { usedNative: false, fallbackSpace: space };
}

export function insertMentionAtRange(
  editor: HTMLElement,
  range: Range,
  chipElement: HTMLSpanElement,
  doc: Document = document,
  win: Window = window,
): { usedNative: boolean; fallbackSpace?: Text } {
  return insertInlineChipDirect(editor, range, chipElement, doc, win);
}

export function insertPasteChipAtRange(
  editor: HTMLElement,
  range: Range,
  chipElement: HTMLSpanElement,
  doc: Document = document,
  win: Window = window,
): { usedNative: boolean; fallbackSpace?: Text } {
  return insertInlineChipDirect(editor, range, chipElement, doc, win);
}

export function insertCodeRefChipAtRange(
  editor: HTMLElement,
  range: Range,
  chipElement: HTMLSpanElement,
  doc: Document = document,
  win: Window = window,
): { usedNative: boolean; fallbackSpace?: Text } {
  return insertInlineChipDirect(editor, range, chipElement, doc, win);
}

export function clearRangeNative(
  editor: HTMLElement,
  range: Range,
  doc: Document = document,
  win: Window = window,
): boolean {
  editor.focus();
  const sel = win.getSelection();
  applySelectionRange(sel, range);
  if (typeof doc.execCommand === "function") {
    try {
      breakTypingCoalescing(editor, range, doc, sel);
      if (doc.execCommand("delete")) {
        return true;
      }
    } catch {
      // Fall back to direct range deletion below.
    }
  }
  range.deleteContents();
  range.collapse(true);
  applySelectionRange(sel, range);
  return false;
}

function isValidAttachmentKind(value: unknown): value is AttachmentKind {
  return value === "image" || value === "video" || value === "code" || value === "doc" || value === "file";
}

export function parseClipboardDraftSegments(raw: string): DraftSegment[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const out: DraftSegment[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") {
        if (item.text.length > 0) out.push({ type: "text", text: item.text });
      } else if (
        item.type === "mention" &&
        typeof item.attachmentId === "string" &&
        typeof item.label === "string"
      ) {
        out.push({
          type: "mention",
          attachmentId: item.attachmentId,
          label: item.label,
          ...(typeof item.path === "string" && item.path ? { path: item.path } : {}),
          kind: isValidAttachmentKind(item.kind) ? item.kind : "file",
        });
      } else if (
        item.type === "quote" &&
        typeof item.id === "string" &&
        typeof item.text === "string" &&
        item.text.length > 0
      ) {
        out.push({ type: "quote", id: item.id, text: item.text });
      } else if (
        item.type === "paste" &&
        typeof item.id === "string" &&
        typeof item.text === "string" &&
        item.text.length > 0
      ) {
        out.push({ type: "paste", id: item.id, text: item.text });
      } else if (
        item.type === "codeRef" &&
        typeof item.id === "string" &&
        typeof item.path === "string" &&
        item.path.length > 0 &&
        typeof item.startLine === "number" &&
        Number.isSafeInteger(item.startLine) &&
        item.startLine >= 1
      ) {
        const endLine =
          typeof item.endLine === "number" && Number.isSafeInteger(item.endLine) && item.endLine >= item.startLine
            ? item.endLine
            : item.startLine;
        out.push({ type: "codeRef", id: item.id, path: item.path, startLine: item.startLine, endLine });
      }
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export interface PlusMenuKeyGuardInput {
  visible: boolean;
  inInertSubtree: boolean;
  hasModalDialog: boolean;
  isIme: boolean;
  view: "root" | "context" | "skills" | "plugins";
  key: string;
  targetInsidePlus: boolean;
  targetIsDocumentBody: boolean;
  targetIsExternalEditable?: boolean;
  hasOtherVisibleOverlay?: boolean;
}

export function shouldHandlePlusMenuKey(input: PlusMenuKeyGuardInput): boolean {
  if (!input.visible || input.inInertSubtree || input.hasModalDialog || input.isIme) {
    return false;
  }
  if (input.key === "Escape") {
    return !input.targetIsExternalEditable && !input.hasOtherVisibleOverlay;
  }
  if (input.view !== "root") return false;
  if (input.key === "ArrowDown" || input.key === "ArrowUp" || input.key === "Enter") {
    return input.targetInsidePlus || input.targetIsDocumentBody;
  }
  return false;
}

export function extractSelectedSegments(
  editor: HTMLElement,
  range: Range,
  doc: Document = document,
): { segments: DraftSegment[]; hasStructured: boolean; expandedRange: Range | null } {
  if (range.collapsed || !editor.contains(range.startContainer) || !editor.contains(range.endContainer)) {
    return { segments: [], hasStructured: false, expandedRange: null };
  }
  const expanded = typeof range.cloneRange === "function" ? range.cloneRange() : range;
  const startChip = findEnclosingChip(editor, expanded.startContainer);
  if (startChip && typeof expanded.setStartBefore === "function") {
    expanded.setStartBefore(startChip);
  }
  const endChip = findEnclosingChip(editor, expanded.endContainer);
  if (endChip && typeof expanded.setEndAfter === "function") {
    expanded.setEndAfter(endChip);
  }

  const host = doc.createElement("div");
  host.appendChild(expanded.cloneContents());
  const segments = parseDomToSegments(host);
  const hasStructured = segments.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  return { segments, hasStructured, expandedRange: expanded };
}

export function reconcilePastedSegments(
  segments: readonly DraftSegment[],
  validAttachments: readonly AttachmentItem[],
  existingQuoteIds: ReadonlySet<string>,
  makeQuoteId: () => string,
  existingPasteIds: ReadonlySet<string> = new Set(),
  makePasteId: () => string = makeQuoteId,
  existingCodeRefIds: ReadonlySet<string> = new Set(),
  makeCodeRefId: () => string = makeQuoteId,
): DraftSegment[] {
  const byId = new Map<string, AttachmentItem>();
  const byPath = new Map<string, AttachmentItem>();
  for (const att of validAttachments) {
    byId.set(att.id, att);
    if (att.path && !byPath.has(att.path)) byPath.set(att.path, att);
  }

  const usedQuoteIds = new Set(existingQuoteIds);
  const usedPasteIds = new Set(existingPasteIds);
  const usedCodeRefIds = new Set(existingCodeRefIds);
  const out: DraftSegment[] = [];
  const pushText = (text: string) => {
    const normalized = normalizePastedText(text);
    if (!normalized) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += normalized;
    } else {
      out.push({ type: "text", text: normalized });
    }
  };

  for (const seg of segments) {
    if (seg.type === "text") {
      pushText(seg.text);
      continue;
    }
    if (seg.type === "quote") {
      let id = seg.id;
      if (!id || usedQuoteIds.has(id)) {
        id = makeQuoteId();
      }
      usedQuoteIds.add(id);
      out.push({ type: "quote", id, text: normalizePastedText(seg.text) });
      continue;
    }
    if (seg.type === "paste") {
      let id = seg.id;
      if (!id || usedPasteIds.has(id)) {
        id = makePasteId();
      }
      usedPasteIds.add(id);
      const normalized = normalizePastedText(seg.text);
      if (normalized) {
        registerPasteText(id, normalized);
        out.push({ type: "paste", id, text: normalized });
      }
      continue;
    }
    if (seg.type === "codeRef") {
      let id = seg.id;
      if (!id || usedCodeRefIds.has(id)) {
        id = makeCodeRefId();
      }
      usedCodeRefIds.add(id);
      if (seg.path && seg.startLine >= 1) {
        out.push({
          type: "codeRef",
          id,
          path: seg.path,
          startLine: seg.startLine,
          endLine: Math.max(seg.startLine, seg.endLine),
        });
      }
      continue;
    }
    const matched = byId.get(seg.attachmentId) ?? (seg.path ? byPath.get(seg.path) : undefined);
    if (matched) {
      out.push({
        type: "mention",
        attachmentId: matched.id,
        label: attachmentDisplayLabel(matched),
        ...(matched.path ? { path: matched.path } : {}),
        kind: matched.kind,
      });
    } else {
      pushText(`@${seg.label}`);
    }
  }

  return out;
}

export function insertSegmentsAtRange(
  editor: HTMLElement,
  range: Range,
  segments: readonly DraftSegment[],
  createChipElement: (
    segment: Extract<DraftSegment, { type: "mention" | "quote" | "paste" | "codeRef" }>,
  ) => HTMLSpanElement,
  doc: Document = document,
  win: Window = window,
): { usedNative: boolean; lastInsertedNode?: Node } {
  const hasStructured = segments.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  if (!hasStructured) {
    const plain = segments
      .map((seg) => (seg.type === "text" ? seg.text : ""))
      .join("");
    const res = insertPlainTextAtRange(editor, range, plain, doc, win);
    return { usedNative: res.usedNative, lastInsertedNode: res.fallbackNode };
  }

  editor.focus();
  const sel = win.getSelection?.() ?? null;
  applySelectionRange(sel, range);

  range.deleteContents();
  const frag = doc.createDocumentFragment();
  let lastInsertedNode: Node | undefined;
  for (const seg of segments) {
    const node: Node =
      seg.type === "text" ? doc.createTextNode(seg.text) : createChipElement(seg);
    frag.appendChild(node);
    lastInsertedNode = node;
  }
  range.insertNode(frag);
  if (sel && lastInsertedNode && typeof doc.createRange === "function") {
    const caret = doc.createRange();
    if (lastInsertedNode.nodeType === TEXT_NODE) {
      caret.setStart(lastInsertedNode, (lastInsertedNode.textContent ?? "").length);
    } else if (typeof caret.setStartAfter === "function") {
      caret.setStartAfter(lastInsertedNode);
    } else if (lastInsertedNode.parentNode) {
      const idx = Array.prototype.indexOf.call(lastInsertedNode.parentNode.childNodes, lastInsertedNode);
      if (idx >= 0) caret.setStart(lastInsertedNode.parentNode, idx + 1);
    }
    caret.collapse(true);
    applySelectionRange(sel, caret);
  }
  return { usedNative: false, lastInsertedNode };
}

function deleteStructuredChipNative(
  editor: HTMLElement,
  selector: ".quote-chip" | ".paste-chip" | ".code-ref-chip",
  dataKey: "quoteId" | "pasteId" | "codeRefId",
  targetId: string,
  doc: Document = document,
  win: Window = window,
): boolean {
  if (!targetId) return false;
  const chips = Array.from(editor.querySelectorAll<HTMLElement>(selector));
  const chip = chips.find((el) => el.dataset[dataKey] === targetId);
  if (!chip || !chip.parentNode) return false;
  return removeChipElementInPlace(editor, chip, doc, win);
}

/**
 * Remove an inline chip node directly from the DOM without WebKit's native `delete`
 * command (which jumps the caret to the start of the line on `contenteditable="false"`
 * spans), tidy any boundary auto-inserted space, merge adjacent text nodes, and place
 * the collapsed caret at the exact position where the chip used to sit.
 */
export function removeChipElementInPlace(
  editor: HTMLElement,
  chip: HTMLElement,
  doc: Document = document,
  win: Window = window,
): boolean {
  const parent = chip.parentNode;
  if (!parent || !editor.contains(chip)) return false;

  const siblings = parent.childNodes;
  let chipIndex = -1;
  for (let i = 0; i < siblings.length; i += 1) {
    if (siblings[i] === chip) {
      chipIndex = i;
      break;
    }
  }
  if (chipIndex < 0) return false;

  const prev = chip.previousSibling;
  let next = chip.nextSibling;

  // Tidy a single auto-inserted trailing space when at a left or right boundary.
  if (next && next.nodeType === TEXT_NODE) {
    const nextText = next.textContent ?? "";
    if (/^[ \u00A0]/.test(nextText)) {
      const atLeftBoundary =
        !prev ||
        (prev.nodeType === TEXT_NODE &&
          /^(?:[\u200B]*|[\s\S]*[\s\u00A0])$/.test(prev.textContent ?? "")) ||
        (prev.nodeType === ELEMENT_NODE && prev.nodeName === "BR");
      const atRightBoundary = /^[ \u00A0]$/.test(nextText) && !next.nextSibling;
      if (atLeftBoundary || atRightBoundary) {
        const trimmed = nextText.slice(1);
        if (trimmed.length === 0) {
          const afterNext = next.nextSibling;
          parent.removeChild(next);
          next = afterNext;
        } else {
          next.textContent = trimmed;
        }
      }
    }
  }

  parent.removeChild(chip);

  // Keep empty block wrappers editable in WebKit by adding a sentinel <br>.
  if (parent !== editor && parent.childNodes.length === 0 && typeof doc.createElement === "function") {
    parent.appendChild(doc.createElement("br"));
  }

  const sel = win.getSelection?.() ?? null;
  if (sel && typeof doc.createRange === "function") {
    const caret = doc.createRange();
    if (prev && prev.nodeType === TEXT_NODE && next && next.nodeType === TEXT_NODE) {
      const leftText = prev.textContent ?? "";
      const rightText = next.textContent ?? "";
      const seam = leftText.length;
      prev.textContent = `${leftText}${rightText}`;
      parent.removeChild(next);
      caret.setStart(prev, seam);
    } else if (prev && prev.nodeType === TEXT_NODE) {
      caret.setStart(prev, (prev.textContent ?? "").length);
    } else if (next && next.nodeType === TEXT_NODE) {
      caret.setStart(next, 0);
    } else {
      const clampedIdx = Math.max(0, Math.min(chipIndex, parent.childNodes.length));
      caret.setStart(parent, clampedIdx);
    }
    caret.collapse(true);
    editor.focus();
    applySelectionRange(sel, caret);
  }
  return true;
}

/**
 * Delete a non-collapsed Range containing inline chips directly in place, merging
 * adjacent text nodes and leaving the collapsed caret at the exact start of the range
 * so WebKit never jumps the caret to line start.
 */
export function deleteRangeInPlace(
  editor: HTMLElement,
  range: Range,
  doc: Document = document,
  win: Window = window,
): boolean {
  if (range.collapsed || !editor.contains(range.startContainer) || !editor.contains(range.endContainer)) {
    return false;
  }
  const expanded = typeof range.cloneRange === "function" ? range.cloneRange() : range;
  const startChip = findEnclosingChip(editor, expanded.startContainer);
  if (startChip && typeof expanded.setStartBefore === "function") {
    expanded.setStartBefore(startChip);
  }
  const endChip = findEnclosingChip(editor, expanded.endContainer);
  if (endChip && typeof expanded.setEndAfter === "function") {
    expanded.setEndAfter(endChip);
  }

  expanded.deleteContents();
  expanded.collapse(true);

  const container = expanded.startContainer;
  const offset = expanded.startOffset;
  if (container.nodeType === ELEMENT_NODE) {
    if (
      container !== editor &&
      container.childNodes.length === 0 &&
      typeof doc.createElement === "function"
    ) {
      container.appendChild(doc.createElement("br"));
      expanded.setStart(container, 0);
      expanded.collapse(true);
    } else {
      const prev = offset > 0 ? container.childNodes[offset - 1] : null;
      const next = offset < container.childNodes.length ? container.childNodes[offset] : null;
      if (prev && prev.nodeType === TEXT_NODE && next && next.nodeType === TEXT_NODE) {
        const leftText = prev.textContent ?? "";
        const seam = leftText.length;
        prev.textContent = `${leftText}${next.textContent ?? ""}`;
        container.removeChild(next);
        expanded.setStart(prev, seam);
        expanded.collapse(true);
      } else if (prev && prev.nodeType === TEXT_NODE) {
        expanded.setStart(prev, (prev.textContent ?? "").length);
        expanded.collapse(true);
      } else if (next && next.nodeType === TEXT_NODE) {
        expanded.setStart(next, 0);
        expanded.collapse(true);
      }
    }
  }

  const sel = win.getSelection?.() ?? null;
  editor.focus();
  applySelectionRange(sel, expanded);
  return true;
}

/**
 * Mark inline chips that intersect a non-collapsed selection inside `editor` with
 * `data-selected="true"` so CSS highlights the entire pill atomically instead of
 * ragged partial text selection.
 */
export function syncSelectedChipHighlights(
  editor: HTMLElement,
  win: Window = window,
): boolean {
  const chips = Array.from(editor.querySelectorAll<HTMLElement>(INLINE_CHIP_SELECTOR));
  if (chips.length === 0) return false;
  const sel = win.getSelection?.() ?? null;
  const activeRange =
    sel && sel.rangeCount > 0 && !sel.isCollapsed
      ? sel.getRangeAt(0)
      : null;
  const insideEditor = Boolean(
    activeRange &&
      editor.contains(activeRange.startContainer) &&
      editor.contains(activeRange.endContainer),
  );
  let anySelected = false;
  for (const chip of chips) {
    let selected = false;
    if (insideEditor && activeRange) {
      if (typeof activeRange.intersectsNode === "function") {
        try {
          selected = activeRange.intersectsNode(chip);
        } catch {
          selected = false;
        }
      } else {
        selected =
          activeRange.startContainer === chip ||
          activeRange.endContainer === chip ||
          chip.contains(activeRange.startContainer) ||
          chip.contains(activeRange.endContainer);
      }
    }
    if (selected) {
      chip.dataset.selected = "true";
      anySelected = true;
    } else if (chip.dataset.selected) {
      delete chip.dataset.selected;
    }
  }
  return anySelected;
}

export function deleteQuoteChipNative(
  editor: HTMLElement,
  quoteId: string,
  doc: Document = document,
  win: Window = window,
): boolean {
  return deleteStructuredChipNative(editor, ".quote-chip", "quoteId", quoteId, doc, win);
}

export function deletePasteChipNative(
  editor: HTMLElement,
  pasteId: string,
  doc: Document = document,
  win: Window = window,
): boolean {
  return deleteStructuredChipNative(editor, ".paste-chip", "pasteId", pasteId, doc, win);
}

export function deleteCodeRefChipNative(
  editor: HTMLElement,
  codeRefId: string,
  doc: Document = document,
  win: Window = window,
): boolean {
  return deleteStructuredChipNative(editor, ".code-ref-chip", "codeRefId", codeRefId, doc, win);
}

export function clearEditorContentsNative(
  editor: HTMLElement,
  doc: Document = document,
  win: Window = window,
): boolean {
  const sel = win.getSelection();
  if (sel && typeof doc.execCommand === "function") {
    try {
      const range = doc.createRange();
      range.selectNodeContents(editor);
      applySelectionRange(sel, range);
      if (doc.execCommand("delete")) {
        return true;
      }
    } catch {
      // Fall back to clearing innerHTML below.
    }
  }
  editor.innerHTML = "";
  return false;
}

export function hasHardBreakBeforeCaret(
  editor: HTMLElement,
  caretContainer: Node,
  caretOffset: number,
): boolean {
  let reached = false;
  let hasSeenBlockOrContent = false;
  let finishedBlock = false;

  const visitChild = (node: Node): boolean => {
    if (finishedBlock) return true;
    if (node === caretContainer) {
      return walk(node);
    }
    if (node.nodeType === TEXT_NODE) {
      const text = (node.textContent ?? "").replace(/\u200B/g, "");
      if (text.includes("\n")) return true;
      if (text.length > 0) hasSeenBlockOrContent = true;
      return false;
    }
    if (node.nodeType !== ELEMENT_NODE) return false;
    const el = node as HTMLElement;

    if (isInlineChipNode(el)) {
      hasSeenBlockOrContent = true;
      return false;
    }
    if (el.nodeName === "BR") {
      if (el.parentNode && el.parentNode !== editor && el.parentNode.childNodes.length === 1) {
        return false;
      }
      return true;
    }
    if (isBlockElement(el)) {
      if (hasSeenBlockOrContent) return true;
      hasSeenBlockOrContent = true;
      if (walk(el)) return true;
      if (!reached) finishedBlock = true;
      return false;
    }
    return walk(el);
  };

  const walk = (container: Node): boolean => {
    if (container === caretContainer) {
      if (container.nodeType === TEXT_NODE) {
        const before = (container.textContent ?? "").slice(0, caretOffset);
        reached = true;
        return before.includes("\n");
      }
      const limit = Math.min(caretOffset, container.childNodes.length);
      for (let i = 0; i < limit; i += 1) {
        if (visitChild(container.childNodes[i])) return true;
        if (reached) return false;
      }
      reached = true;
      return finishedBlock;
    }

    const children = container.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      if (visitChild(children[i])) return true;
      if (reached) return false;
    }
    return false;
  };

  return walk(editor);
}

export function hasHardBreakAfterCaret(
  editor: HTMLElement,
  caretContainer: Node,
  caretOffset: number,
): boolean {
  let pastCaret = false;
  let hasSeenContentBeforeBlock = false;
  let lastTextEndedWithNewline = false;

  const walk = (container: Node): boolean => {
    if (container === caretContainer && container.nodeType === TEXT_NODE) {
      const text = (container.textContent ?? "").replace(/\u200B/g, "");
      const before = text.slice(0, caretOffset);
      const after = text.slice(caretOffset);
      if (before.length > 0) {
        lastTextEndedWithNewline = before.endsWith("\n");
      }
      pastCaret = true;
      hasSeenContentBeforeBlock = true;
      if (after.includes("\n")) return true;
      if (after.length > 0) {
        lastTextEndedWithNewline = after.endsWith("\n");
      }
      return false;
    }

    const children = container.childNodes;
    const isCaretElement = container === caretContainer;
    if (isCaretElement && caretOffset === 0) {
      pastCaret = true;
    }

    for (let i = 0; i < children.length; i += 1) {
      if (isCaretElement && i === caretOffset) {
        pastCaret = true;
        if (caretOffset > 0) hasSeenContentBeforeBlock = true;
      }

      const node = children[i];
      if (!pastCaret) {
        if (node.nodeType === TEXT_NODE) {
          if (node === caretContainer) {
            if (walk(node)) return true;
          } else {
            const text = (node.textContent ?? "").replace(/\u200B/g, "");
            if (text.length > 0) {
              lastTextEndedWithNewline = text.endsWith("\n");
              hasSeenContentBeforeBlock = true;
            }
          }
          continue;
        }
        if (node.nodeType !== ELEMENT_NODE) continue;
        const el = node as HTMLElement;
        if (isInlineChipNode(el)) {
          lastTextEndedWithNewline = false;
          hasSeenContentBeforeBlock = true;
          continue;
        }
        if (el.nodeName === "BR") {
          lastTextEndedWithNewline = true;
          hasSeenContentBeforeBlock = true;
          continue;
        }
        if (isBlockElement(el)) {
          const wasPastBefore = pastCaret;
          if (walk(el)) return true;
          if (!wasPastBefore && pastCaret) {
            // Exited the block that contained the caret: any meaningful sibling after it is a new line.
            if (hasMeaningfulNodesAfter(editor, el)) return true;
          }
          hasSeenContentBeforeBlock = true;
          continue;
        }
        if (walk(el)) return true;
        continue;
      }

      // Past caret: inspect nodes after caret.
      if (node.nodeType === TEXT_NODE) {
        const text = (node.textContent ?? "").replace(/\u200B/g, "");
        if (text.includes("\n")) return true;
        if (text.length > 0) {
          lastTextEndedWithNewline = false;
          hasSeenContentBeforeBlock = true;
        }
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      if (isInlineChipNode(el)) {
        lastTextEndedWithNewline = false;
        hasSeenContentBeforeBlock = true;
        continue;
      }
      if (el.nodeName === "BR") {
        if (isTrailingSentinelBr(editor, container, i, lastTextEndedWithNewline)) {
          continue;
        }
        return true;
      }
      if (isBlockElement(el)) {
        if (hasSeenContentBeforeBlock) return true;
        hasSeenContentBeforeBlock = true;
        if (walk(el)) return true;
        if (hasMeaningfulNodesAfter(editor, el)) return true;
        continue;
      }
      if (walk(el)) return true;
    }

    if (isCaretElement && caretOffset >= children.length) {
      pastCaret = true;
    }
    return false;
  };

  return walk(editor);
}

function pickUsableRect(
  rects: ArrayLike<RectLike> | null | undefined,
  pick: "first" | "last",
): RectLike | null {
  if (!rects || rects.length === 0) return null;
  if (pick === "first") {
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      if (r && r.height > 0) return r;
    }
    return null;
  }
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    const r = rects[i];
    if (r && r.height > 0) return r;
  }
  return null;
}

function measureTextCharRect(
  doc: Document,
  textNode: Text,
  start: number,
  end: number,
  pick: "first" | "last",
): RectLike | null {
  if (start >= end || typeof doc.createRange !== "function") return null;
  const r = doc.createRange();
  r.setStart(textNode, start);
  r.setEnd(textNode, end);
  return pickUsableRect(r.getClientRects?.(), pick);
}

function measureNodeEdgeRect(
  doc: Document,
  node: Node,
  side: "start" | "end",
): RectLike | null {
  if (node.nodeType === TEXT_NODE) {
    const text = node.textContent ?? "";
    if (!text) return null;
    if (side === "end") {
      if (text.endsWith("\n")) return null;
      return measureTextCharRect(doc, node as Text, text.length - 1, text.length, "last");
    }
    if (text.startsWith("\n")) return null;
    return measureTextCharRect(doc, node as Text, 0, 1, "first");
  }
  if (node.nodeType === ELEMENT_NODE) {
    const el = node as HTMLElement;
    const rect = el.getBoundingClientRect?.();
    if (rect && rect.height > 0) return rect;
  }
  return null;
}

export function getCaretVisualRect(caretRange: Range, doc: Document): RectLike | null {
  const direct = pickUsableRect(caretRange.getClientRects?.(), "last");
  if (direct) return direct;

  const container = caretRange.startContainer;
  const offset = caretRange.startOffset;
  if (container.nodeType === TEXT_NODE) {
    const textNode = container as Text;
    const len = (textNode.textContent ?? "").length;
    if (offset > 0) {
      const prev = measureTextCharRect(doc, textNode, offset - 1, offset, "last");
      if (prev) return prev;
    }
    if (offset < len) {
      const next = measureTextCharRect(doc, textNode, offset, offset + 1, "first");
      if (next) return next;
    }
    return null;
  }

  if (container.nodeType === ELEMENT_NODE) {
    const children = container.childNodes;
    if (offset > 0) {
      const prev = measureNodeEdgeRect(doc, children[offset - 1], "end");
      if (prev) return prev;
    }
    if (offset < children.length) {
      const next = measureNodeEdgeRect(doc, children[offset], "start");
      if (next) return next;
    }
  }
  return null;
}

function collectInlineRects(
  editor: HTMLElement,
  caretContainer: Node,
  caretOffset: number,
  side: "before" | "after",
  doc: Document,
): RectLike[] {
  const rects: RectLike[] = [];
  if (typeof doc.createRange !== "function") return rects;

  const pushTextSlice = (node: Text, start: number, end: number) => {
    if (start >= end) return;
    const range = doc.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const list = range.getClientRects?.();
    if (!list) return;
    for (let i = 0; i < list.length; i += 1) {
      const r = list[i];
      if (r && r.height > 0 && r.width > 0) {
        rects.push(r);
      }
    }
  };

  const pushElementRect = (el: HTMLElement) => {
    const r = el.getBoundingClientRect?.();
    if (r && r.height > 0 && r.width > 0) {
      rects.push(r);
    }
  };

  if (side === "before") {
    let reached = false;
    const walk = (container: Node) => {
      if (reached) return;
      if (container === caretContainer) {
        if (container.nodeType === TEXT_NODE) {
          pushTextSlice(container as Text, 0, caretOffset);
          reached = true;
          return;
        }
        const limit = Math.min(caretOffset, container.childNodes.length);
        for (let i = 0; i < limit; i += 1) {
          visit(container.childNodes[i]);
          if (reached) return;
        }
        reached = true;
        return;
      }
      for (let i = 0; i < container.childNodes.length; i += 1) {
        visit(container.childNodes[i]);
        if (reached) return;
      }
    };
    const visit = (node: Node) => {
      if (reached) return;
      if (node === caretContainer) {
        walk(node);
        return;
      }
      if (node.nodeType === TEXT_NODE) {
        pushTextSlice(node as Text, 0, (node.textContent ?? "").length);
        return;
      }
      if (node.nodeType !== ELEMENT_NODE) return;
      const el = node as HTMLElement;
      if (isInlineChipNode(el)) {
        pushElementRect(el);
        return;
      }
      walk(el);
    };
    walk(editor);
    return rects;
  }

  let pastCaret = false;
  const walkAfter = (container: Node) => {
    if (container === caretContainer && container.nodeType === TEXT_NODE) {
      const textNode = container as Text;
      pushTextSlice(textNode, caretOffset, (textNode.textContent ?? "").length);
      pastCaret = true;
      return;
    }
    const isCaretEl = container === caretContainer;
    if (isCaretEl && caretOffset === 0) {
      pastCaret = true;
    }
    for (let i = 0; i < container.childNodes.length; i += 1) {
      if (isCaretEl && i === caretOffset) {
        pastCaret = true;
      }
      const node = container.childNodes[i];
      if (!pastCaret) {
        if (node === caretContainer || node.nodeType === ELEMENT_NODE) {
          walkAfter(node);
        }
        continue;
      }
      if (node.nodeType === TEXT_NODE) {
        pushTextSlice(node as Text, 0, (node.textContent ?? "").length);
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      if (isInlineChipNode(el)) {
        pushElementRect(el);
        continue;
      }
      walkAfter(el);
    }
    if (isCaretEl && caretOffset >= container.childNodes.length) {
      pastCaret = true;
    }
  };
  walkAfter(editor);
  return rects;
}

function isEditorDomEmpty(editor: HTMLElement): boolean {
  let sawBlock = false;
  let rootBrCount = 0;
  const walk = (container: Node, isRoot: boolean): boolean => {
    const children = container.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (node.nodeType === TEXT_NODE) {
        const raw = node.textContent ?? "";
        if (raw.length > 0 && (raw.includes("\u200B") ? raw.replace(/\u200B/g, "").length > 0 : true)) {
          return false;
        }
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      if (isInlineChipNode(el)) return false;
      if (isBlockElement(el)) {
        if (sawBlock || i > 0) return false;
        sawBlock = true;
        if (!walk(el, false)) return false;
        continue;
      }
      if (el.nodeName === "BR") {
        if (isRoot) {
          rootBrCount += 1;
          if (rootBrCount > 1) return false;
        } else if (children.length > 1) {
          return false;
        }
        continue;
      }
      if (!walk(el, false)) return false;
    }
    return true;
  };
  return walk(editor, true);
}

/**
 * Determine whether the collapsed caret is visually on the first or last line of `editor`,
 * accounting for hard line breaks (`\n`, `<br>`, `<div>`, `<p>`), soft line wrapping,
 * mention chips, and non-collapsed selections.
 */
export function isCaretOnVisualEdgeLine(
  editor: HTMLElement,
  edge: "first" | "last",
  win: Window = window,
  doc: Document = document,
): boolean {
  const sel = win.getSelection?.();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    return false;
  }

  if (isEditorDomEmpty(editor)) {
    return true;
  }

  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !editor.contains(sel.anchorNode)) {
    return false;
  }

  const caretRange = sel.getRangeAt(0);
  const { startContainer, startOffset } = caretRange;

  if (edge === "first") {
    if (hasHardBreakBeforeCaret(editor, startContainer, startOffset)) {
      return false;
    }
  } else {
    if (hasHardBreakAfterCaret(editor, startContainer, startOffset)) {
      return false;
    }
  }

  const caretRect = getCaretVisualRect(caretRange, doc);
  if (!caretRect) {
    return true;
  }

  const sideRects = collectInlineRects(
    editor,
    startContainer,
    startOffset,
    edge === "first" ? "before" : "after",
    doc,
  );
  for (const rect of sideRects) {
    const tolerance = Math.max(2, Math.min(rect.height, caretRect.height) * 0.25);
    if (edge === "first") {
      if (caretRect.top >= rect.bottom - tolerance) {
        return false;
      }
    } else if (rect.top >= caretRect.bottom - tolerance) {
      return false;
    }
  }
  return true;
}

export interface AdjacentRemovableChip {
  kind: "quote" | "paste" | "codeRef";
  id: string;
}

export interface AdjacentChipHit {
  chip: HTMLElement;
  trailingSpace?: {
    node: Text;
    index: number;
  };
}

function toRemovableChip(node: Node): AdjacentRemovableChip | null {
  if (isQuoteChipNode(node)) {
    const id = (node as HTMLElement).dataset.quoteId || "";
    return id ? { kind: "quote", id } : null;
  }
  if (isPasteChipNode(node)) {
    const id = (node as HTMLElement).dataset.pasteId || "";
    return id ? { kind: "paste", id } : null;
  }
  if (isCodeRefChipNode(node)) {
    const id = (node as HTMLElement).dataset.codeRefId || "";
    return id ? { kind: "codeRef", id } : null;
  }
  return null;
}

function findPrecedingInlineChip(editor: HTMLElement, startNode: Node): HTMLElement | null {
  let cur: Node | null = startNode;
  while (cur && cur !== editor) {
    if (cur.nodeType === ELEMENT_NODE && isBlockElement(cur as HTMLElement)) {
      break;
    }
    const parent: Node | null = cur.parentNode;
    if (!parent) break;
    const children = parent.childNodes;
    let idx = -1;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i] === cur) {
        idx = i;
        break;
      }
    }
    for (let i = idx - 1; i >= 0; i -= 1) {
      const prev = children[i];
      if (prev.nodeType === TEXT_NODE) {
        if ((prev.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
        continue;
      }
      return isInlineChipNode(prev) ? (prev as HTMLElement) : null;
    }
    cur = parent;
  }
  return null;
}

/**
 * Find an inline chip (`mention`, `codeRef`, `quote`, or `paste`) immediately adjacent to
 * the collapsed caret for 2-step armed Backspace/Delete handling. On backward deletion,
 * also detects a single trailing auto-inserted space right after a chip so the first
 * Backspace removes the space and arms the chip, and the second Backspace deletes it.
 */
export function findAdjacentChipElementForDeletion(
  editor: HTMLElement,
  direction: "backward" | "forward",
  win: Window = window,
): AdjacentChipHit | null {
  const sel = win.getSelection?.();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.startContainer)) return null;

  const { startContainer, startOffset } = range;

  if (direction === "backward") {
    if (startContainer.nodeType === TEXT_NODE) {
      const rawBefore = (startContainer.textContent ?? "").slice(0, startOffset);
      const cleanBefore = rawBefore.replace(/\u200B/g, "");
      if (cleanBefore.length === 0) {
        const chip = findPrecedingInlineChip(editor, startContainer);
        return chip ? { chip } : null;
      }
      if (cleanBefore === " " || cleanBefore === "\u00A0") {
        const chip = findPrecedingInlineChip(editor, startContainer);
        if (chip) {
          const spaceIdx = rawBefore.search(/[ \u00A0]/);
          if (spaceIdx >= 0) {
            return { chip, trailingSpace: { node: startContainer as Text, index: spaceIdx } };
          }
        }
      }
      return null;
    }

    if (startContainer.nodeType === ELEMENT_NODE && startOffset > 0) {
      for (let i = startOffset - 1; i >= 0; i -= 1) {
        const prev = startContainer.childNodes[i];
        if (prev.nodeType === TEXT_NODE) {
          const raw = prev.textContent ?? "";
          const clean = raw.replace(/\u200B/g, "");
          if (clean.length === 0) continue;
          if (clean === " " || clean === "\u00A0") {
            const chip = findPrecedingInlineChip(editor, prev);
            if (chip) {
              const spaceIdx = raw.search(/[ \u00A0]/);
              if (spaceIdx >= 0) {
                return { chip, trailingSpace: { node: prev as Text, index: spaceIdx } };
              }
            }
          }
          return null;
        }
        return isInlineChipNode(prev) ? { chip: prev as HTMLElement } : null;
      }
    }

    const chip = findPrecedingInlineChip(editor, startContainer);
    return chip ? { chip } : null;
  }

  // Forward (Delete)
  let cur: Node | null = startContainer;
  if (cur.nodeType === TEXT_NODE) {
    const afterText = (cur.textContent ?? "").slice(startOffset).replace(/\u200B/g, "");
    if (afterText.length > 0) return null;
  } else if (cur.nodeType === ELEMENT_NODE) {
    for (let i = startOffset; i < cur.childNodes.length; i += 1) {
      const next = cur.childNodes[i];
      if (next.nodeType === TEXT_NODE) {
        if ((next.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
        continue;
      }
      return isInlineChipNode(next) ? { chip: next as HTMLElement } : null;
    }
  }

  while (cur && cur !== editor) {
    if (cur.nodeType === ELEMENT_NODE && isBlockElement(cur as HTMLElement)) {
      break;
    }
    const parent: Node | null = cur.parentNode;
    if (!parent) break;
    const children = parent.childNodes;
    let idx = -1;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i] === cur) {
        idx = i;
        break;
      }
    }
    for (let i = idx + 1; i < children.length; i += 1) {
      const next = children[i];
      if (next.nodeType === TEXT_NODE) {
        if ((next.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
        continue;
      }
      return isInlineChipNode(next) ? { chip: next as HTMLElement } : null;
    }
    cur = parent;
  }
  return null;
}

/**
 * Remove a single trailing space character right after a chip and keep the collapsed
 * caret immediately after the chip (so the chip can be armed for 2nd-press deletion).
 */
export function removeTrailingSpaceAfterChip(
  editor: HTMLElement,
  chip: HTMLElement,
  trailingSpace: { node: Text; index: number },
  doc: Document = document,
  win: Window = window,
): void {
  const { node, index } = trailingSpace;
  const raw = node.textContent ?? "";
  if (index < 0 || index >= raw.length) return;
  const nextText = `${raw.slice(0, index)}${raw.slice(index + 1)}`;
  const parent = node.parentNode;
  if (nextText.length === 0 && parent) {
    parent.removeChild(node);
  } else {
    node.textContent = nextText;
  }
  const sel = win.getSelection?.() ?? null;
  if (sel && typeof doc.createRange === "function" && editor.contains(chip)) {
    const caret = doc.createRange();
    if (nextText.length > 0 && editor.contains(node)) {
      caret.setStart(node, index);
    } else {
      caret.setStartAfter(chip);
    }
    caret.collapse(true);
    applySelectionRange(sel, caret);
  }
}

/**
 * When the collapsed caret is immediately after (Backspace) or immediately before (Delete)
 * a `.quote-chip` or `.paste-chip` block, return that chip so keydown can remove it reliably
 * across WebKit/WKWebView contentEditable quirks.
 */
export function findAdjacentRemovableChipForDeletion(
  editor: HTMLElement,
  direction: "backward" | "forward",
  win: Window = window,
): AdjacentRemovableChip | null {
  const sel = win.getSelection?.();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.startContainer)) return null;

  const { startContainer, startOffset } = range;

  if (direction === "backward") {
    let cur: Node | null = startContainer;
    if (cur.nodeType === TEXT_NODE) {
      const beforeText = (cur.textContent ?? "").slice(0, startOffset).replace(/\u200B/g, "");
      if (beforeText.length > 0) return null;
    } else if (cur.nodeType === ELEMENT_NODE) {
      if (startOffset > 0) {
        for (let i = startOffset - 1; i >= 0; i -= 1) {
          const prev = cur.childNodes[i];
          if (prev.nodeType === TEXT_NODE) {
            if ((prev.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
            continue;
          }
          return toRemovableChip(prev);
        }
      }
    }

    while (cur && cur !== editor) {
      if (cur.nodeType === ELEMENT_NODE && isBlockElement(cur as HTMLElement)) {
        break;
      }
      const parent: Node | null = cur.parentNode;
      if (!parent) break;
      const children = parent.childNodes;
      let idx = -1;
      for (let i = 0; i < children.length; i += 1) {
        if (children[i] === cur) {
          idx = i;
          break;
        }
      }
      for (let i = idx - 1; i >= 0; i -= 1) {
        const prev = children[i];
        if (prev.nodeType === TEXT_NODE) {
          if ((prev.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
          continue;
        }
        return toRemovableChip(prev);
      }
      cur = parent;
    }
    return null;
  }

  // Forward (Delete)
  let cur: Node | null = startContainer;
  if (cur.nodeType === TEXT_NODE) {
    const afterText = (cur.textContent ?? "").slice(startOffset).replace(/\u200B/g, "");
    if (afterText.length > 0) return null;
  } else if (cur.nodeType === ELEMENT_NODE) {
    for (let i = startOffset; i < cur.childNodes.length; i += 1) {
      const next = cur.childNodes[i];
      if (next.nodeType === TEXT_NODE) {
        if ((next.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
        continue;
      }
      return toRemovableChip(next);
    }
  }

  while (cur && cur !== editor) {
    if (cur.nodeType === ELEMENT_NODE && isBlockElement(cur as HTMLElement)) {
      break;
    }
    const parent: Node | null = cur.parentNode;
    if (!parent) break;
    const children = parent.childNodes;
    let idx = -1;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i] === cur) {
        idx = i;
        break;
      }
    }
    for (let i = idx + 1; i < children.length; i += 1) {
      const next = children[i];
      if (next.nodeType === TEXT_NODE) {
        if ((next.textContent ?? "").replace(/\u200B/g, "").length > 0) return null;
        continue;
      }
      return toRemovableChip(next);
    }
    cur = parent;
  }
  return null;
}

/**
 * When the collapsed caret is immediately after (Backspace) or immediately before (Delete)
 * a `.quote-chip` block, return that quote's id so keydown can remove it reliably across
 * WebKit/WKWebView contentEditable quirks.
 */
export function findAdjacentQuoteForDeletion(
  editor: HTMLElement,
  direction: "backward" | "forward",
  win: Window = window,
): string | null {
  const hit = findAdjacentRemovableChipForDeletion(editor, direction, win);
  return hit?.kind === "quote" ? hit.id : null;
}

/**
 * Capture the active caret position in terms of normalized `DraftSegment[]` coordinates
 * so smart undo/redo restores the exact cursor offset across DOM re-renders.
 */
export function readComposerCaretPosition(
  editor: HTMLElement,
  segments: readonly DraftSegment[],
  win: Window = window,
): ComposerCaretPosition {
  if (segments.length === 0) return { kind: "end" };
  const sel = win.getSelection?.();
  if (!sel || sel.rangeCount === 0) return { kind: "end" };
  const range = sel.getRangeAt(0);
  const rawContainer = range.endContainer ?? range.startContainer;
  const rawOffset = range.endContainer ? range.endOffset : range.startOffset;
  if (!rawContainer || !editor.contains(rawContainer)) return { kind: "end" };

  let caretContainer: Node = rawContainer;
  let caretOffset = rawOffset;
  const enclosingChip = findEnclosingChip(editor, caretContainer);
  if (enclosingChip && enclosingChip.parentNode) {
    const siblings = enclosingChip.parentNode.childNodes;
    let chipIdx = 0;
    for (let i = 0; i < siblings.length; i += 1) {
      if (siblings[i] === enclosingChip) {
        chipIdx = i + 1;
        break;
      }
    }
    caretContainer = enclosingChip.parentNode;
    caretOffset = chipIdx;
  }

  const validPasteIds = new Set<string>();
  const chipSegIndices: number[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type !== "text") {
      chipSegIndices.push(i);
      if (seg.type === "paste" && seg.id) {
        validPasteIds.add(seg.id);
      }
    }
  }

  let reached = false;
  let chipCount = 0;
  let textCharsSinceLastChip = 0;
  let emittedAnyOutput = false;
  let lastEndedWithNewline = false;

  const emitText = (raw: string) => {
    const clean = raw.includes("\u200B") ? raw.replace(/\u200B/g, "") : raw;
    if (!clean) return;
    textCharsSinceLastChip += clean.length;
    emittedAnyOutput = true;
    lastEndedWithNewline = clean.endsWith("\n");
  };

  const emitChip = () => {
    chipCount += 1;
    textCharsSinceLastChip = 0;
    emittedAnyOutput = true;
    lastEndedWithNewline = false;
  };

  const walk = (container: Node, isRoot: boolean, hasFollowingAncestor: boolean) => {
    if (reached) return;
    if (container === caretContainer && container.nodeType === TEXT_NODE) {
      emitText((container.textContent ?? "").slice(0, caretOffset));
      reached = true;
      return;
    }

    const children = container.childNodes;
    const len = children.length;
    if (container === caretContainer && caretOffset <= 0) {
      reached = true;
      return;
    }

    let lastMeaningfulIdx = -1;
    if (!hasFollowingAncestor) {
      for (let j = len - 1; j >= 0; j -= 1) {
        if (isMeaningfulNode(children[j])) {
          lastMeaningfulIdx = j;
          break;
        }
      }
    }

    for (let i = 0; i < len; i += 1) {
      if (container === caretContainer && i === caretOffset) {
        reached = true;
        return;
      }
      const node = children[i];
      if (node.nodeType === TEXT_NODE) {
        if (node === caretContainer) {
          walk(node, false, hasFollowingAncestor);
          return;
        }
        emitText(node.textContent ?? "");
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as HTMLElement;

      if (isMentionChipNode(el) || isQuoteChipNode(el) || isCodeRefChipNode(el)) {
        emitChip();
        continue;
      }

      if (isPasteChipNode(el)) {
        const id = el.dataset.pasteId || "";
        const hasText = Boolean(
          (id && (validPasteIds.has(id) || resolvePasteText(id))) || el.dataset.pasteText,
        );
        if (hasText) {
          emitChip();
        }
        continue;
      }

      const hasFollowing = hasFollowingAncestor || i < lastMeaningfulIdx;

      if (el.nodeName === "BR") {
        if (isTrailingSentinelBr(editor, container, i, lastEndedWithNewline, hasFollowing)) {
          continue;
        }
        if (!isRoot && len === 1) {
          continue;
        }
        emitText("\n");
        continue;
      }

      if (isBlockElement(el)) {
        if (i > 0 || emittedAnyOutput) {
          emitText("\n");
        }
        walk(el, false, hasFollowing);
        if (reached) return;
        continue;
      }

      walk(el, false, hasFollowing);
      if (reached) return;
    }

    if (container === caretContainer && caretOffset >= len) {
      reached = true;
    }
  };

  walk(editor, true, false);

  const prevChipSegIdx =
    chipCount > 0 ? (chipSegIndices[Math.min(chipCount, chipSegIndices.length) - 1] ?? -1) : -1;
  const candidateSegIdx = prevChipSegIdx + 1;
  const candidateSeg = segments[candidateSegIdx];
  if (candidateSeg && candidateSeg.type === "text") {
    return {
      kind: "text",
      segmentIndex: candidateSegIdx,
      charOffset: Math.max(0, Math.min(textCharsSinceLastChip, candidateSeg.text.length)),
    };
  }
  if (prevChipSegIdx >= 0) {
    return { kind: "afterSegment", segmentIndex: prevChipSegIdx };
  }
  if (segments.length > 0) {
    return { kind: "beforeSegment", segmentIndex: 0 };
  }
  return { kind: "end" };
}
