import {
  attachmentDisplayLabel,
  removeMentionSegments,
  type AttachmentItem,
  type AttachmentKind,
  type DraftSegment,
} from "../chat/composer-model";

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

export function normalizePastedText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function isHistoryInputType(inputType: string | null | undefined): boolean {
  return inputType === "historyUndo" || inputType === "historyRedo";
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
): boolean {
  const br = parent.childNodes[index];
  if (!br || hasMeaningfulNodesAfter(root, br)) return false;

  const children = parent.childNodes;
  if (parent !== root && children.length === 1) return true;
  if (parent === root && children.length === 1) return true;

  const prev = index > 0 ? children[index - 1] : null;
  if (prev && prev.nodeName === "BR") return true;
  if (isMentionChipNode(prev) || isQuoteChipNode(prev)) return true;
  if (precedingEndedWithNewline) return true;
  return false;
}

export function parseDomToSegments(root: HTMLElement): DraftSegment[] {
  const raw: DraftSegment[] = [];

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

  const walk = (container: Node, isRoot: boolean) => {
    const children = Array.from(container.childNodes);
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (node.nodeType === TEXT_NODE) {
        pushText((node.textContent ?? "").replace(/\u200B/g, ""));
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

      if (el.nodeName === "BR") {
        if (isTrailingSentinelBr(root, container, i, endsWithNewline())) {
          continue;
        }
        if (!isRoot && children.length === 1) {
          continue;
        }
        pushText("\n");
        continue;
      }

      if (isBlockElement(el)) {
        if (i > 0 || raw.length > 0) {
          pushText("\n");
        }
        walk(el, false);
        continue;
      }

      walk(el, false);
    }
  };

  walk(root, true);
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

  if (typeof doc.execCommand === "function") {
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

function hasSpaceImmediatelyBeforeCaret(sel: Selection | null): boolean {
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return true;
  const range = sel.getRangeAt(0);
  if (range.startContainer.nodeType === TEXT_NODE) {
    const text = range.startContainer.textContent ?? "";
    const ch = range.startOffset > 0 ? text[range.startOffset - 1] : "";
    return ch === " " || ch === "\u00A0";
  }
  if (range.startContainer.nodeType === ELEMENT_NODE && range.startOffset > 0) {
    const prev = range.startContainer.childNodes[range.startOffset - 1];
    if (prev && prev.nodeType === TEXT_NODE) {
      const text = prev.textContent ?? "";
      const ch = text.length > 0 ? text[text.length - 1] : "";
      return ch === " " || ch === "\u00A0";
    }
    return false;
  }
  return true;
}

function countMentionChips(editor: HTMLElement, attachmentId: string): number {
  let count = 0;
  for (const el of Array.from(editor.querySelectorAll<HTMLElement>(".mention-chip"))) {
    if ((el.dataset.attachmentId || el.dataset.mentionId || "") === attachmentId) {
      count += 1;
    }
  }
  return count;
}

function findEnclosingChip(editor: HTMLElement, node: Node | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== editor) {
    if (isMentionChipNode(cur) || isQuoteChipNode(cur)) {
      return cur as HTMLElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

function ensureCaretOutsideChip(
  editor: HTMLElement,
  sel: Selection | null,
  doc: Document,
): void {
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return;
  const cur = sel.getRangeAt(0);
  const chip = findEnclosingChip(editor, cur.startContainer);
  if (!chip || !chip.parentNode || typeof doc.createRange !== "function") return;
  const fixed = doc.createRange();
  const next = chip.nextSibling;
  if (next && next.nodeType === TEXT_NODE && (next.textContent ?? "").startsWith(" ")) {
    fixed.setStart(next, 1);
  } else {
    fixed.setStartAfter(chip);
  }
  fixed.collapse(true);
  applySelectionRange(sel, fixed);
}

export function insertMentionAtRange(
  editor: HTMLElement,
  range: Range,
  chipElement: HTMLSpanElement,
  doc: Document = document,
  win: Window = window,
): { usedNative: boolean; fallbackSpace?: Text } {
  editor.focus();
  applySelectionRange(win.getSelection(), range);

  const attachmentId = chipElement.dataset.attachmentId || chipElement.dataset.mentionId || "";
  if (typeof doc.execCommand === "function") {
    try {
      const beforeCount = countMentionChips(editor, attachmentId);
      if (doc.execCommand("insertHTML", false, `${chipElement.outerHTML} `)) {
        const afterCount = countMentionChips(editor, attachmentId);
        if (afterCount > beforeCount) {
          const sel = win.getSelection();
          ensureCaretOutsideChip(editor, sel, doc);
          if (!hasSpaceImmediatelyBeforeCaret(sel)) {
            doc.execCommand("insertText", false, " ");
          }
          ensureCaretOutsideChip(editor, win.getSelection(), doc);
          return { usedNative: true };
        }
      }
    } catch {
      // Fall back to direct Range insertion when execCommand is unavailable.
    }
  }

  range.deleteContents();
  const space = doc.createTextNode(" ");
  const frag = doc.createDocumentFragment();
  frag.appendChild(chipElement);
  frag.appendChild(space);
  range.insertNode(frag);
  return { usedNative: false, fallbackSpace: space };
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
  const hasStructured = segments.some((seg) => seg.type === "mention" || seg.type === "quote");
  return { segments, hasStructured, expandedRange: expanded };
}

export function reconcilePastedSegments(
  segments: readonly DraftSegment[],
  validAttachments: readonly AttachmentItem[],
  existingQuoteIds: ReadonlySet<string>,
  makeQuoteId: () => string,
): DraftSegment[] {
  const byId = new Map<string, AttachmentItem>();
  const byPath = new Map<string, AttachmentItem>();
  for (const att of validAttachments) {
    byId.set(att.id, att);
    if (att.path && !byPath.has(att.path)) byPath.set(att.path, att);
  }

  const usedQuoteIds = new Set(existingQuoteIds);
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
  createChipElement: (segment: Extract<DraftSegment, { type: "mention" | "quote" }>) => HTMLSpanElement,
  doc: Document = document,
  win: Window = window,
): { usedNative: boolean; lastInsertedNode?: Node } {
  const hasStructured = segments.some((seg) => seg.type === "mention" || seg.type === "quote");
  if (!hasStructured) {
    const plain = segments
      .map((seg) => (seg.type === "text" ? seg.text : ""))
      .join("");
    const res = insertPlainTextAtRange(editor, range, plain, doc, win);
    return { usedNative: res.usedNative, lastInsertedNode: res.fallbackNode };
  }

  editor.focus();
  const sel = win.getSelection();
  applySelectionRange(sel, range);

  const htmlParts: string[] = [];
  let structuredCount = 0;
  for (const seg of segments) {
    if (seg.type === "text") {
      htmlParts.push(escapeHtml(seg.text).replace(/\n/g, "<br>"));
    } else {
      structuredCount += 1;
      htmlParts.push(createChipElement(seg).outerHTML);
    }
  }

  if (typeof doc.execCommand === "function") {
    try {
      const beforeChips = editor.querySelectorAll(".mention-chip, .quote-chip").length;
      breakTypingCoalescing(editor, range, doc, sel);
      if (doc.execCommand("insertHTML", false, htmlParts.join(""))) {
        const afterChips = editor.querySelectorAll(".mention-chip, .quote-chip").length;
        if (afterChips >= beforeChips + structuredCount) {
          ensureCaretOutsideChip(editor, sel, doc);
          if (sel && sel.rangeCount > 0) {
            const cur = sel.getRangeAt(0);
            if (editor.contains(cur.startContainer)) {
              const after = typeof cur.cloneRange === "function" ? cur.cloneRange() : cur;
              breakTypingCoalescing(editor, after, doc, sel);
            }
          }
          return { usedNative: true };
        }
      }
    } catch {
      // Fall back to direct Range insertion below.
    }
  }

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
  return { usedNative: false, lastInsertedNode };
}

export function deleteQuoteChipNative(
  editor: HTMLElement,
  quoteId: string,
  doc: Document = document,
  win: Window = window,
): boolean {
  if (!quoteId || typeof doc.execCommand !== "function" || typeof doc.createRange !== "function") {
    return false;
  }
  const chips = Array.from(editor.querySelectorAll<HTMLElement>(".quote-chip"));
  const chip = chips.find((el) => el.dataset.quoteId === quoteId);
  if (!chip || !chip.parentNode) return false;

  const range = doc.createRange();
  range.setStartBefore(chip);
  range.setEndAfter(chip);

  // Tidy an auto-inserted trailing space at boundaries so native delete matches removeQuoteSegment.
  const next = chip.nextSibling;
  if (next && next.nodeType === TEXT_NODE) {
    const nextText = next.textContent ?? "";
    if (nextText.startsWith(" ")) {
      const prev = chip.previousSibling;
      const atLeftBoundary =
        !prev ||
        (prev.nodeType === TEXT_NODE &&
          /^(?:[\u200B]*|[\s\S]*\s)$/.test(prev.textContent ?? ""));
      const atRightBoundary = nextText === " " && !next.nextSibling;
      if (atLeftBoundary || atRightBoundary) {
        range.setEnd(next, 1);
      }
    }
  }

  editor.focus();
  const sel = win.getSelection();
  applySelectionRange(sel, range);
  try {
    breakTypingCoalescing(editor, range, doc, sel);
    if (doc.execCommand("delete")) {
      const stillExists = Array.from(editor.querySelectorAll<HTMLElement>(".quote-chip")).some(
        (el) => el.dataset.quoteId === quoteId,
      );
      return !stillExists;
    }
  } catch {
    // Fall back to store-driven removal when execCommand fails.
  }
  return false;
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

    if (isMentionChipNode(el) || isQuoteChipNode(el)) {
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
        if (isMentionChipNode(el) || isQuoteChipNode(el)) {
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
      if (isMentionChipNode(el) || isQuoteChipNode(el)) {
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
      if (isMentionChipNode(el) || isQuoteChipNode(el)) {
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
      if (isMentionChipNode(el) || isQuoteChipNode(el)) {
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

  const isEmpty = parseDomToSegments(editor).length === 0;
  if (isEmpty) {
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
          if (isQuoteChipNode(prev)) {
            return (prev as HTMLElement).dataset.quoteId || null;
          }
          return null;
        }
      }
    }

    while (cur && cur !== editor) {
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
        if (isQuoteChipNode(prev)) {
          return (prev as HTMLElement).dataset.quoteId || null;
        }
        return null;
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
      if (isQuoteChipNode(next)) {
        return (next as HTMLElement).dataset.quoteId || null;
      }
      return null;
    }
  }

  while (cur && cur !== editor) {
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
      if (isQuoteChipNode(next)) {
        return (next as HTMLElement).dataset.quoteId || null;
      }
      return null;
    }
    cur = parent;
  }
  return null;
}
