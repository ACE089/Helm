import { textRangeInElement } from "./file-navigation";

export const CODE_REF_HOVER_CLASS = "code-ref-hover";
export const CODE_REF_HOVER_ATTR = "data-helm-ref-hover";

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

export interface CodeRefHoverHandle {
  el: HTMLElement;
  start: number;
  end: number;
  rects: DOMRect[];
  clear: () => void;
}

interface TextSlice {
  node: Text;
  sliceStart: number;
  sliceEnd: number;
}

function collectTextSlices(root: HTMLElement, start: number, end: number): TextSlice[] {
  const slices: TextSlice[] = [];
  let pos = 0;

  const walk = (node: Node): boolean => {
    if (node.nodeType === TEXT_NODE) {
      const len = node.nodeValue?.length ?? 0;
      if (len > 0) {
        const nodeStart = pos;
        const nodeEnd = pos + len;
        if (nodeEnd > start && nodeStart < end) {
          slices.push({
            node: node as Text,
            sliceStart: Math.max(0, start - nodeStart),
            sliceEnd: Math.min(len, end - nodeStart),
          });
        }
        pos = nodeEnd;
        if (pos >= end) return true;
      }
      return false;
    }
    const children = node.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      if (walk(children[i])) return true;
    }
    return false;
  };

  walk(root);
  return slices;
}

function collectElementRects(el: HTMLElement): DOMRect[] {
  if (typeof el.getClientRects === "function") {
    const list = el.getClientRects();
    if (list && list.length > 0) return Array.from(list);
  }
  if (typeof el.getBoundingClientRect === "function") {
    return [el.getBoundingClientRect()];
  }
  return [];
}

function selectionIntersectsNodes(doc: Document | null, nodes: readonly Text[]): boolean {
  const sel =
    doc?.defaultView?.getSelection?.() ??
    (typeof window !== "undefined" ? window.getSelection?.() : null);
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  for (let i = 0; i < sel.rangeCount; i += 1) {
    let range: Range;
    try {
      range = sel.getRangeAt(i);
    } catch {
      continue;
    }
    for (const node of nodes) {
      try {
        if (typeof range.intersectsNode === "function") {
          if (range.intersectsNode(node)) return true;
        } else if (range.startContainer === node || range.endContainer === node) {
          return true;
        }
      } catch {
        // Ignore cross-document or detached range checks.
      }
    }
  }
  return false;
}

function splitTextNode(doc: Document, textNode: Text, offset: number): Text {
  if (typeof textNode.splitText === "function") {
    return textNode.splitText(offset);
  }
  const value = textNode.nodeValue ?? "";
  const head = value.slice(0, offset);
  const tail = value.slice(offset);
  textNode.nodeValue = head;
  const tailNode = doc.createTextNode(tail);
  const parent = textNode.parentNode;
  if (parent) {
    parent.insertBefore(tailNode, textNode.nextSibling);
  }
  return tailNode;
}

function unwrapHoverSpan(wrapper: Element): void {
  if (!wrapper.isConnected || !wrapper.parentNode) return;
  const parent = wrapper.parentNode;
  const prev = wrapper.previousSibling;
  const next = wrapper.nextSibling;
  const afterNext = next ? next.nextSibling : null;

  let firstMoved: Node | null = null;
  while (wrapper.firstChild) {
    const child = wrapper.firstChild;
    if (!firstMoved) firstMoved = child;
    parent.insertBefore(child, wrapper);
  }
  parent.removeChild(wrapper);

  if (firstMoved) {
    let anchor: Node = firstMoved;
    if (prev && prev.nodeType === TEXT_NODE && anchor.nodeType === TEXT_NODE) {
      prev.nodeValue = (prev.nodeValue ?? "") + (anchor.nodeValue ?? "");
      parent.removeChild(anchor);
      anchor = prev;
    }
    while (
      anchor.nodeType === TEXT_NODE &&
      anchor.nextSibling &&
      anchor.nextSibling !== afterNext &&
      anchor.nextSibling.nodeType === TEXT_NODE
    ) {
      const sibling = anchor.nextSibling;
      anchor.nodeValue = (anchor.nodeValue ?? "") + (sibling.nodeValue ?? "");
      parent.removeChild(sibling);
    }
  } else if (prev && prev.nodeType === TEXT_NODE && next && next.nodeType === TEXT_NODE) {
    prev.nodeValue = (prev.nodeValue ?? "") + (next.nodeValue ?? "");
    parent.removeChild(next);
  }
}

export function applyCodeRefHover(
  lineEl: HTMLElement,
  start: number,
  end: number,
  precomputedRects?: DOMRect[],
): CodeRefHoverHandle | null {
  if (start < 0 || end <= start) return null;
  const slices = collectTextSlices(lineEl, start, end);
  if (slices.length === 0) return null;

  // Fast path: entire span covers a single Text node that is the sole child of an inner HTMLElement.
  if (slices.length === 1) {
    const { node, sliceStart, sliceEnd } = slices[0];
    const len = node.nodeValue?.length ?? 0;
    const parent = node.parentNode;
    if (
      parent &&
      parent !== lineEl &&
      parent.nodeType === ELEMENT_NODE &&
      parent.childNodes.length === 1 &&
      sliceStart === 0 &&
      sliceEnd === len
    ) {
      const parentEl = parent as HTMLElement;
      parentEl.classList.add(CODE_REF_HOVER_CLASS);
      const rects = precomputedRects !== undefined ? precomputedRects : collectElementRects(parentEl);
      let cleared = false;
      return {
        el: lineEl,
        start,
        end,
        rects,
        clear: () => {
          if (cleared) return;
          cleared = true;
          parentEl.classList.remove(CODE_REF_HOVER_CLASS);
        },
      };
    }
  }

  const doc = lineEl.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return null;

  // Do not mutate text nodes while a non-collapsed user selection intersects them.
  if (selectionIntersectsNodes(doc, slices.map((s) => s.node))) {
    let rects: DOMRect[];
    if (precomputedRects !== undefined) {
      rects = precomputedRects;
    } else {
      const range = textRangeInElement(lineEl, start, end);
      rects = range && typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
    }
    return {
      el: lineEl,
      start,
      end,
      rects,
      clear: () => {},
    };
  }

  // Surgical wrap path: split only the intersecting text slices and wrap in lightweight spans.
  const wrappers: HTMLElement[] = [];
  for (const { node, sliceStart, sliceEnd } of slices) {
    const parent = node.parentNode;
    if (!parent) continue;
    let target: Text = node;
    const sliceLen = sliceEnd - sliceStart;
    if (sliceStart > 0) {
      target = splitTextNode(doc, target, sliceStart);
    }
    const targetLen = target.nodeValue?.length ?? 0;
    if (sliceLen < targetLen) {
      splitTextNode(doc, target, sliceLen);
    }
    const wrapper = doc.createElement("span");
    wrapper.classList.add(CODE_REF_HOVER_CLASS);
    wrapper.setAttribute(CODE_REF_HOVER_ATTR, "true");
    parent.insertBefore(wrapper, target);
    wrapper.appendChild(target);
    wrappers.push(wrapper);
  }

  if (wrappers.length === 0) return null;

  let rects: DOMRect[];
  if (precomputedRects !== undefined) {
    rects = precomputedRects;
  } else {
    rects = [];
    for (const wrapper of wrappers) {
      rects.push(...collectElementRects(wrapper));
    }
  }

  let cleared = false;
  return {
    el: lineEl,
    start,
    end,
    rects,
    clear: () => {
      if (cleared) return;
      cleared = true;
      for (let i = wrappers.length - 1; i >= 0; i -= 1) {
        unwrapHoverSpan(wrappers[i]);
      }
    },
  };
}

export function clearStaleCodeRefHovers(root: ParentNode | null | undefined): void {
  if (!root || typeof root.querySelectorAll !== "function") return;
  const wrapped = Array.from(root.querySelectorAll(`[${CODE_REF_HOVER_ATTR}="true"]`));
  for (let i = wrapped.length - 1; i >= 0; i -= 1) {
    unwrapHoverSpan(wrapped[i]);
  }
  const classed = Array.from(root.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`));
  for (let i = 0; i < classed.length; i += 1) {
    classed[i].classList.remove(CODE_REF_HOVER_CLASS);
  }
  const maybeEl = root as Partial<Element>;
  if (maybeEl.nodeType === ELEMENT_NODE && maybeEl.classList?.contains(CODE_REF_HOVER_CLASS)) {
    maybeEl.classList.remove(CODE_REF_HOVER_CLASS);
  }
}
