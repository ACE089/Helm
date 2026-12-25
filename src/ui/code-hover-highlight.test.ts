import { describe, expect, it } from "vitest";
import {
  applyCodeRefHover,
  clearStaleCodeRefHovers,
  CODE_REF_HOVER_ATTR,
  CODE_REF_HOVER_CLASS,
  type CodeRefHoverHandle,
} from "./code-hover-highlight";

class MockClassList {
  private readonly classes = new Set<string>();

  constructor(initial: string[] = []) {
    for (const c of initial) this.classes.add(c);
  }

  add(...tokens: string[]): void {
    for (const t of tokens) this.classes.add(t);
  }

  remove(...tokens: string[]): void {
    for (const t of tokens) this.classes.delete(t);
  }

  contains(token: string): boolean {
    return this.classes.has(token);
  }

  values(): string[] {
    return Array.from(this.classes);
  }
}

class MockNode {
  nodeType: number;
  parentNode: MockElement | null = null;
  childNodes: MockNode[] = [];
  ownerDocument: MockDocument;

  constructor(nodeType: number, ownerDocument: MockDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get isConnected(): boolean {
    let cur: MockNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.root) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild(): MockNode | null {
    return this.childNodes[0] ?? null;
  }

  get previousSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  contains(target: MockNode | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MockText extends MockNode {
  private _value: string;

  constructor(value: string, ownerDocument: MockDocument) {
    super(3, ownerDocument);
    this._value = value;
  }

  get nodeValue(): string {
    return this._value;
  }

  set nodeValue(val: string) {
    this._value = val;
  }

  get data(): string {
    return this._value;
  }

  get textContent(): string {
    return this._value;
  }

  splitText(offset: number): MockText {
    const tail = new MockText(this._value.slice(offset), this.ownerDocument);
    this._value = this._value.slice(0, offset);
    if (this.parentNode) {
      this.parentNode.insertBefore(tail, this.nextSibling);
    }
    return tail;
  }
}

class MockElement extends MockNode {
  tagName: string;
  classList: MockClassList;
  attributes = new Map<string, string>();
  rect: DOMRect;

  constructor(
    tagName: string,
    ownerDocument: MockDocument,
    opts?: { classes?: string[]; rect?: Partial<DOMRect> },
  ) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.classList = new MockClassList(opts?.classes);
    const r = opts?.rect ?? {};
    this.rect = {
      x: r.x ?? 10,
      y: r.y ?? 20,
      width: r.width ?? 40,
      height: r.height ?? 16,
      top: r.top ?? 20,
      left: r.left ?? 10,
      right: r.right ?? 50,
      bottom: r.bottom ?? 36,
      toJSON: () => ({}),
    } as DOMRect;
  }

  get textContent(): string {
    return this.childNodes
      .map((child) => (child instanceof MockText ? child.nodeValue : (child as MockElement).textContent))
      .join("");
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild<T extends MockNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MockNode>(newNode: T, referenceNode: MockNode | null): T {
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    newNode.parentNode = this;
    if (!referenceNode) {
      this.childNodes.push(newNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(referenceNode);
    if (idx < 0) {
      this.childNodes.push(newNode);
    } else {
      this.childNodes.splice(idx, 0, newNode);
    }
    return newNode;
  }

  removeChild<T extends MockNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  getClientRects(): DOMRect[] {
    return [this.rect];
  }

  getBoundingClientRect(): DOMRect {
    return this.rect;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const visit = (node: MockNode) => {
      if (node instanceof MockElement) {
        if (matchesSimpleSelector(node, selector)) results.push(node);
        for (const child of node.childNodes) visit(child);
      }
    };
    for (const child of this.childNodes) visit(child);
    return results;
  }
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  if (selector.startsWith(".")) {
    return el.classList.contains(selector.slice(1));
  }
  const attrMatch = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
  if (attrMatch) {
    return el.getAttribute(attrMatch[1]) === attrMatch[2];
  }
  return false;
}

class MockRange {
  startContainer: MockNode | null = null;
  startOffset = 0;
  endContainer: MockNode | null = null;
  endOffset = 0;
  private readonly rect: DOMRect;

  constructor(rect?: Partial<DOMRect>) {
    this.rect = {
      x: rect?.x ?? 5,
      y: rect?.y ?? 5,
      width: rect?.width ?? 30,
      height: rect?.height ?? 14,
      top: rect?.top ?? 5,
      left: rect?.left ?? 5,
      right: rect?.right ?? 35,
      bottom: rect?.bottom ?? 19,
      toJSON: () => ({}),
    } as DOMRect;
  }

  setStart(node: MockNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node: MockNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }

  intersectsNode(node: MockNode): boolean {
    return node === this.startContainer || node === this.endContainer;
  }

  getClientRects(): DOMRect[] {
    return [this.rect];
  }
}

class MockDocument {
  root: MockElement;
  selection: {
    isCollapsed: boolean;
    rangeCount: number;
    getRangeAt: (i: number) => MockRange;
  } | null = null;
  defaultView: { getSelection: () => MockDocument["selection"] };

  constructor() {
    this.root = new MockElement("div", this);
    this.defaultView = { getSelection: () => this.selection };
  }

  createElement(tag: string, opts?: { classes?: string[]; rect?: Partial<DOMRect> }): MockElement {
    return new MockElement(tag, this, opts);
  }

  createTextNode(text: string): MockText {
    return new MockText(text, this);
  }

  createRange(): MockRange {
    return new MockRange();
  }

  createTreeWalker(root: MockElement, whatToShow: number) {
    const nodes: MockNode[] = [];
    const walk = (n: MockNode) => {
      if (whatToShow === 4 && n.nodeType === 3) nodes.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(root);
    let idx = -1;
    return {
      nextNode: () => {
        idx += 1;
        return nodes[idx] ?? null;
      },
    };
  }
}

function asEl(el: MockElement): HTMLElement {
  return el as unknown as HTMLElement;
}

describe("applyCodeRefHover", () => {
  it("uses the zero-DOM-allocation fast path when a single syntax span matches the exact token", () => {
    const doc = new MockDocument();
    const line = doc.createElement("div");
    doc.root.appendChild(line);

    const kwSpan = doc.createElement("span", { classes: ["hljs-keyword"] });
    kwSpan.appendChild(doc.createTextNode("class"));
    const space = doc.createTextNode(" ");
    const typeSpan = doc.createElement("span", {
      classes: ["hljs-title"],
      rect: { left: 60, top: 10, right: 120, bottom: 26, width: 60, height: 16 },
    });
    typeSpan.appendChild(doc.createTextNode("Service"));
    line.appendChild(kwSpan);
    line.appendChild(space);
    line.appendChild(typeSpan);

    const handle = applyCodeRefHover(asEl(line), 6, 13)!;
    expect(handle).not.toBeNull();
    expect(typeSpan.classList.contains(CODE_REF_HOVER_CLASS)).toBe(true);
    expect(typeSpan.getAttribute(CODE_REF_HOVER_ATTR)).toBeNull();
    expect(line.childNodes).toHaveLength(3);
    expect(typeSpan.childNodes).toHaveLength(1);
    expect(handle.rects).toHaveLength(1);
    expect(handle.rects[0].left).toBe(60);

    handle.clear();
    expect(typeSpan.classList.contains(CODE_REF_HOVER_CLASS)).toBe(false);
    expect(line.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(0);
    expect(line.textContent).toBe("class Service");
  });

  it("surgically wraps a substring inside a text node and restores the exact single text node on clear", () => {
    const doc = new MockDocument();
    const line = doc.createElement("div");
    doc.root.appendChild(line);

    const originalText = doc.createTextNode("return helper.compute(value);");
    line.appendChild(originalText);

    // Highlight "compute" at [14, 21)
    const handle = applyCodeRefHover(asEl(line), 14, 21)!;
    expect(handle).not.toBeNull();
    expect(line.childNodes).toHaveLength(3);
    expect(line.childNodes[0].nodeType).toBe(3);
    expect((line.childNodes[0] as MockText).nodeValue).toBe("return helper.");
    const wrapper = line.childNodes[1] as MockElement;
    expect(wrapper.tagName).toBe("SPAN");
    expect(wrapper.classList.contains(CODE_REF_HOVER_CLASS)).toBe(true);
    expect(wrapper.getAttribute(CODE_REF_HOVER_ATTR)).toBe("true");
    expect(wrapper.textContent).toBe("compute");
    expect((line.childNodes[2] as MockText).nodeValue).toBe("(value);");
    expect(line.textContent).toBe("return helper.compute(value);");

    handle.clear();
    expect(line.childNodes).toHaveLength(1);
    expect(line.childNodes[0].nodeType).toBe(3);
    expect((line.childNodes[0] as MockText).nodeValue).toBe("return helper.compute(value);");
    expect(line.textContent).toBe("return helper.compute(value);");
    expect(line.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(0);
    expect(line.querySelectorAll(`[${CODE_REF_HOVER_ATTR}="true"]`)).toHaveLength(0);
  });

  it("handles sequential hover across 7 consecutive tokens with zero leftover highlights", () => {
    const doc = new MockDocument();
    const container = doc.createElement("div");
    doc.root.appendChild(container);

    const line1 = doc.createElement("div");
    line1.appendChild(doc.createTextNode("Foo bar = Baz.create(Alpha, Beta);"));
    const line2 = doc.createElement("div");
    const s1 = doc.createElement("span", { classes: ["hljs-title"] });
    s1.appendChild(doc.createTextNode("Gamma"));
    line2.appendChild(s1);
    line2.appendChild(doc.createTextNode(".run(Delta);"));
    container.appendChild(line1);
    container.appendChild(line2);

    const targets: Array<{ line: MockElement; token: string }> = [
      { line: line1, token: "Foo" },
      { line: line1, token: "Baz" },
      { line: line1, token: "create" },
      { line: line1, token: "Alpha" },
      { line: line1, token: "Beta" },
      { line: line2, token: "Gamma" },
      { line: line2, token: "Delta" },
    ];

    let active: CodeRefHoverHandle | null = null;
    for (const { line, token } of targets) {
      active?.clear();
      const text = line.textContent;
      const start = text.indexOf(token);
      active = applyCodeRefHover(asEl(line), start, start + token.length);
      expect(active).not.toBeNull();

      // Strictly ONLY the current token is highlighted across the entire container.
      const highlighted = container.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`);
      expect(highlighted).toHaveLength(1);
      expect(highlighted[0].textContent).toBe(token);
    }

    active?.clear();
    expect(container.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(0);
    expect(container.querySelectorAll(`[${CODE_REF_HOVER_ATTR}="true"]`)).toHaveLength(0);
    expect(line1.childNodes).toHaveLength(1);
    expect(line1.textContent).toBe("Foo bar = Baz.create(Alpha, Beta);");
    expect(line2.childNodes).toHaveLength(2);
    expect(line2.textContent).toBe("Gamma.run(Delta);");
  });

  it("is idempotent on repeated clear() calls and safe when nodes are disconnected", () => {
    const doc = new MockDocument();
    const line = doc.createElement("div");
    doc.root.appendChild(line);
    line.appendChild(doc.createTextNode("Service.run();"));

    const handle = applyCodeRefHover(asEl(line), 8, 11)!;
    expect(line.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(1);

    // Clear twice -> idempotent
    handle.clear();
    handle.clear();
    expect(line.childNodes).toHaveLength(1);
    expect(line.textContent).toBe("Service.run();");

    // Apply again, then disconnect the line (simulating virtualization or file switch)
    const handle2 = applyCodeRefHover(asEl(line), 0, 7)!;
    doc.root.removeChild(line);
    expect(line.isConnected).toBe(false);
    expect(() => handle2.clear()).not.toThrow();
    expect(() => handle2.clear()).not.toThrow();
  });

  it("does not mutate DOM when an active non-collapsed selection intersects the target text node", () => {
    const doc = new MockDocument();
    const line = doc.createElement("div");
    doc.root.appendChild(line);
    const textNode = doc.createTextNode("Service.run();");
    line.appendChild(textNode);

    const selRange = doc.createRange();
    selRange.setStart(textNode, 0);
    selRange.setEnd(textNode, 7);
    doc.selection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => selRange,
    };

    const handle = applyCodeRefHover(asEl(line), 8, 11)!;
    expect(handle).not.toBeNull();
    expect(handle.rects.length).toBeGreaterThan(0);
    // DOM untouched so active drag-selection is never broken
    expect(line.childNodes).toHaveLength(1);
    expect(line.childNodes[0]).toBe(textNode);
    expect(line.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(0);
    expect(() => handle.clear()).not.toThrow();
  });

  it("cleans up stray hover spans and classes via clearStaleCodeRefHovers", () => {
    const doc = new MockDocument();
    const container = doc.createElement("div");
    doc.root.appendChild(container);

    const lineA = doc.createElement("div");
    const spanA = doc.createElement("span", { classes: ["hljs-title"] });
    spanA.appendChild(doc.createTextNode("OrderService"));
    lineA.appendChild(spanA);

    const lineB = doc.createElement("div");
    lineB.appendChild(doc.createTextNode("order.submit();"));

    container.appendChild(lineA);
    container.appendChild(lineB);

    // Apply without storing handles to simulate leaked/stale hover DOM
    applyCodeRefHover(asEl(lineA), 0, 12);
    applyCodeRefHover(asEl(lineB), 6, 12);
    expect(container.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(2);

    clearStaleCodeRefHovers(asEl(container));
    expect(container.querySelectorAll(`.${CODE_REF_HOVER_CLASS}`)).toHaveLength(0);
    expect(container.querySelectorAll(`[${CODE_REF_HOVER_ATTR}="true"]`)).toHaveLength(0);
    expect(lineB.childNodes).toHaveLength(1);
    expect(lineB.textContent).toBe("order.submit();");
  });

  it("returns null for invalid or out-of-range spans", () => {
    const doc = new MockDocument();
    const line = doc.createElement("div");
    doc.root.appendChild(line);
    line.appendChild(doc.createTextNode("abc"));

    expect(applyCodeRefHover(asEl(line), -1, 2)).toBeNull();
    expect(applyCodeRefHover(asEl(line), 2, 2)).toBeNull();
    expect(applyCodeRefHover(asEl(line), 5, 8)).toBeNull();
  });

  it("uses precomputedRects without triggering post-mutation getClientRects reflow on fast and wrap paths", () => {
    const doc = new MockDocument();
    const precomputed = [
      {
        x: 12,
        y: 34,
        width: 56,
        height: 16,
        top: 34,
        left: 12,
        right: 68,
        bottom: 50,
        toJSON: () => ({}),
      } as DOMRect,
    ];

    // Fast path
    const line1 = doc.createElement("div");
    doc.root.appendChild(line1);
    const span = doc.createElement("span", { classes: ["hljs-title"] });
    span.appendChild(doc.createTextNode("ArchiveService"));
    let fastRectCalls = 0;
    span.getClientRects = () => {
      fastRectCalls += 1;
      return [span.rect];
    };
    line1.appendChild(span);

    const h1 = applyCodeRefHover(asEl(line1), 0, 14, precomputed)!;
    expect(fastRectCalls).toBe(0);
    expect(h1.rects).toBe(precomputed);
    h1.clear();

    // Surgical wrap path
    const line2 = doc.createElement("div");
    doc.root.appendChild(line2);
    line2.appendChild(doc.createTextNode("svc.archive();"));
    let wrapRectCalls = 0;
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag, opts) => {
      const el = origCreate(tag, opts);
      el.getClientRects = () => {
        wrapRectCalls += 1;
        return [el.rect];
      };
      return el;
    };

    const h2 = applyCodeRefHover(asEl(line2), 4, 11, precomputed)!;
    expect(wrapRectCalls).toBe(0);
    expect(h2.rects).toBe(precomputed);
    h2.clear();
  });
});
