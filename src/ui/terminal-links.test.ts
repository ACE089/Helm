import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IBufferCell, IBufferLine, ILink, ILinkProvider, Terminal } from "@xterm/xterm";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  showToast: vi.fn<(text: string, level?: "info" | "warn" | "error") => void>(),
  writeClipboardText: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock("../bridge", () => ({
  bridge: {
    openExternal: mocks.openExternal,
  },
}));

vi.mock("../app-store", () => ({
  useApp: {
    getState: () => ({
      showToast: mocks.showToast,
    }),
  },
}));

vi.mock("./clipboard", () => ({
  writeClipboardText: mocks.writeClipboardText,
}));

import { createTerminalLinkController, openTerminalLink, parseWebUrl } from "./terminal-links";

type Listener = (event: Event) => void;

class FakeTarget {
  private listeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();

  addEventListener(type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const handler = typeof fn === "function" ? fn : fn.handleEvent.bind(fn);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn: handler, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const handler = typeof fn === "function" ? fn : fn.handleEvent.bind(fn);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => entry.fn !== handler || entry.capture !== capture),
    );
  }

  dispatch(type: string, event: Record<string, unknown>, capture?: boolean) {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (capture !== undefined && entry.capture !== capture) continue;
      entry.fn(event as unknown as Event);
    }
  }
}

class FakeElement extends FakeTarget {
  className = "";
  textContent: string | null = "";
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  offsetWidth = 180;
  offsetHeight = 24;
  isConnected = true;
  rect = { left: 10, top: 20, width: 400, height: 200 };

  classList = {
    toggle: (name: string, force?: boolean) => {
      const tokens = this.className.split(/\s+/).filter(Boolean);
      const has = tokens.includes(name);
      const next = force ?? !has;
      if (next && !has) {
        this.className = [...tokens, name].join(" ");
      } else if (!next && has) {
        this.className = tokens.filter((t) => t !== name).join(" ");
      }
      return next;
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  };

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  appendChild(child: FakeElement) {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes: FakeElement[]) {
    for (const child of [...this.children]) child.remove();
    for (const node of nodes) this.appendChild(node);
  }

  querySelector(selector: string): FakeElement | null {
    const className = selector.startsWith(".") ? selector.slice(1) : "";
    for (const child of this.children) {
      if (className && child.classList.contains(className)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((item) => item !== this);
    this.parentElement = null;
  }

  getBoundingClientRect() {
    return this.rect;
  }
}

interface CellSpec {
  chars: string;
  width?: number;
  urlId?: number;
}

function makeCellsFromText(text: string, urlId = 0): CellSpec[] {
  const specs: CellSpec[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef);
    specs.push({ chars: ch, width: isWide ? 2 : 1, urlId });
    if (isWide) specs.push({ chars: "", width: 0, urlId });
  }
  return specs;
}

function makeFakeCell(): IBufferCell & {
  chars: string;
  width: number;
  hasExtendedAttrs: () => boolean;
  extended: { urlId: number };
} {
  const cell = {
    chars: "",
    width: 1,
    extended: { urlId: 0 },
    getChars() {
      return cell.chars;
    },
    getWidth() {
      return cell.width;
    },
    hasExtendedAttrs() {
      return cell.extended.urlId !== 0;
    },
  };
  return cell as unknown as IBufferCell & {
    chars: string;
    width: number;
    hasExtendedAttrs: () => boolean;
    extended: { urlId: number };
  };
}

function makeLine(specs: CellSpec[], isWrapped = false, totalCols?: number): IBufferLine {
  const cols = totalCols ?? specs.length;
  return {
    isWrapped,
    length: cols,
    getCell(col: number, cell?: IBufferCell) {
      if (col < 0 || col >= cols || !cell) return undefined;
      const spec = specs[col] ?? { chars: "", width: 1, urlId: 0 };
      const mutable = cell as ReturnType<typeof makeFakeCell>;
      mutable.chars = spec.chars;
      mutable.width = spec.width ?? 1;
      mutable.extended.urlId = spec.urlId ?? 0;
      return cell;
    },
    getTrimmedLength() {
      let end = specs.length;
      while (end > 0 && (specs[end - 1].chars === "" || specs[end - 1].chars === " ") && !specs[end - 1].urlId) {
        end--;
      }
      return end;
    },
  } as unknown as IBufferLine;
}

/** Matches xterm's internal BufferLine: exposes loadCell(), NOT public getCell(). */
function makeInternalLine(line: IBufferLine) {
  return {
    isWrapped: line.isWrapped,
    length: line.length,
    loadCell(col: number, cell: IBufferCell) {
      return line.getCell(col, cell);
    },
    getTrimmedLength() {
      return (line as IBufferLine & { getTrimmedLength(): number }).getTrimmedLength();
    },
  };
}

function makeMouseEvent(overrides: Partial<MouseEvent> = {}): MouseEvent {
  return {
    button: 0,
    detail: 1,
    clientX: 50,
    clientY: 60,
    altKey: false,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...overrides,
  } as MouseEvent;
}

function createFakeTerminal(
  lines: IBufferLine[],
  options: {
    withCore?: boolean;
    circularWrap?: boolean;
    oscLinks?: Map<number, { id?: string; uri: string }>;
    oscProvideLinks?: (y: number, callback: (links: ILink[] | undefined) => void) => void;
    initialSelection?: boolean;
    cols?: number;
    rows?: number;
    viewportY?: number;
    cellWidth?: number;
    cellHeight?: number;
  } = {},
) {
  let selection = options.initialSelection ?? false;
  let viewportY = options.viewportY ?? 0;
  const cols = options.cols ?? Math.max(40, ...lines.map((l) => l.length));
  const rows = options.rows ?? Math.max(10, lines.length);
  const cellWidth = options.cellWidth ?? 10;
  const cellHeight = options.cellHeight ?? 20;
  const element = new FakeElement();
  element.rect = { left: 10, top: 20, width: cols * cellWidth, height: rows * cellHeight };
  const screenElement = new FakeElement();
  screenElement.className = "xterm-screen";
  screenElement.rect = { left: 10, top: 20, width: cols * cellWidth, height: rows * cellHeight };
  element.appendChild(screenElement);

  const selectionListeners: Array<() => void> = [];
  const scrollListeners: Array<() => void> = [];
  const resizeListeners: Array<() => void> = [];
  const renderListeners: Array<() => void> = [];
  const registeredProviders: ILinkProvider[] = [];
  const disposedProviders: ILinkProvider[] = [];

  const oscProvider = options.oscProvideLinks
    ? { provideLinks: options.oscProvideLinks }
    : undefined;
  const internalLines = lines.map(makeInternalLine);

  const terminal = {
    cols,
    rows,
    element: element as unknown as HTMLElement,
    options: {} as { linkHandler?: Terminal["options"]["linkHandler"] },
    buffer: {
      active: {
        length: lines.length,
        get viewportY() {
          return viewportY;
        },
        getLine: (index: number) => lines[index],
        getNullCell: () => makeFakeCell(),
      },
    },
    hasSelection: () => selection,
    registerLinkProvider(provider: ILinkProvider) {
      registeredProviders.push(provider);
      return {
        dispose() {
          disposedProviders.push(provider);
        },
      };
    },
    onSelectionChange(cb: () => void) {
      selectionListeners.push(cb);
      return { dispose: () => {} };
    },
    onScroll(cb: () => void) {
      scrollListeners.push(cb);
      return { dispose: () => {} };
    },
    onResize(cb: () => void) {
      resizeListeners.push(cb);
      return { dispose: () => {} };
    },
    onRender(cb: () => void) {
      renderListeners.push(cb);
      return { dispose: () => {} };
    },
    ...(options.withCore
      ? {
          _core: {
            screenElement,
            _renderService: {
              dimensions: { css: { cell: { width: cellWidth, height: cellHeight } } },
            },
            ...(oscProvider ? { _linkProviderService: { linkProviders: [oscProvider] } } : {}),
            ...(options.oscLinks
              ? {
                  _oscLinkService: {
                    getLinkData: (id: number) => options.oscLinks?.get(id),
                  },
                }
              : {}),
            _bufferService: {
              buffer: {
                get ydisp() {
                  return viewportY;
                },
                lines: {
                  length: internalLines.length,
                  get: (index: number) => {
                    if (options.circularWrap && internalLines.length > 0) {
                      const wrapped = ((index % internalLines.length) + internalLines.length) % internalLines.length;
                      return internalLines[wrapped];
                    }
                    return internalLines[index];
                  },
                },
              },
            },
          },
        }
      : {}),
  };

  return {
    terminal: terminal as unknown as Terminal,
    element,
    screenElement,
    oscProvider,
    registeredProviders,
    disposedProviders,
    setSelection(next: boolean) {
      selection = next;
      for (const cb of selectionListeners) cb();
    },
    setViewportY(next: number) {
      viewportY = next;
      for (const cb of scrollListeners) cb();
    },
    fireScroll() {
      for (const cb of scrollListeners) cb();
    },
    fireResize() {
      for (const cb of resizeListeners) cb();
    },
    fireRender() {
      for (const cb of renderListeners) cb();
    },
  };
}

let fakeWindow: FakeTarget;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.openExternal.mockReset().mockResolvedValue(undefined);
  mocks.showToast.mockReset();
  mocks.writeClipboardText.mockReset().mockResolvedValue(true);

  fakeWindow = new FakeTarget();
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", {
    createElement: () => new FakeElement(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("parseWebUrl", () => {
  it("accepts http/https and canonicalizes uppercase schemes", () => {
    expect(parseWebUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(parseWebUrl("HTTP://EXAMPLE.COM/path")).toBe("http://example.com/path");
  });

  it("rejects non-http schemes, whitespace, control characters, and malformed URLs", () => {
    for (const invalid of [
      "",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ssh://user@example.com",
      "https://example.com\nopen -a Terminal",
      "https://example.com/with space",
      "https://example.com/\x1b[31m",
      "https://example.com/\u0085",
      "not-a-url",
    ]) {
      expect(parseWebUrl(invalid), invalid).toBeNull();
    }
  });
});

describe("openTerminalLink", () => {
  it("opens valid URLs through bridge.openExternal", async () => {
    await openTerminalLink("https://example.com/docs");
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/docs");
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it("blocks invalid schemes without calling bridge.openExternal", async () => {
    await openTerminalLink("javascript:alert(1)");
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining("只能打开 http 或 https 链接"), "error");
  });

  it("copies and shows info toast on guard_required when clipboard succeeds", async () => {
    mocks.openExternal.mockRejectedValueOnce({ code: "guard_required", message: "blocked" });
    mocks.writeClipboardText.mockResolvedValueOnce(true);

    await openTerminalLink("https://example.com/guarded");
    expect(mocks.writeClipboardText).toHaveBeenCalledWith("https://example.com/guarded");
    expect(mocks.showToast).toHaveBeenCalledWith("已复制链接，请在 ClaudeGuard 的隔离浏览器中打开", "info");
  });

  it("shows warn toast on guard_required when clipboard fails", async () => {
    mocks.openExternal.mockRejectedValueOnce({ code: "guard_required", message: "blocked" });
    mocks.writeClipboardText.mockResolvedValueOnce(false);

    await openTerminalLink("https://example.com/guarded");
    expect(mocks.showToast).toHaveBeenCalledWith("Claude 相关链接需在 ClaudeGuard 的隔离浏览器中打开", "warn");
  });

  it("shows error toast on other bridge errors", async () => {
    mocks.openExternal.mockRejectedValueOnce({ code: "io", message: "boom" });

    await openTerminalLink("https://example.com/fail");
    expect(mocks.showToast).toHaveBeenCalledWith("无法打开链接：boom", "error");
  });
});

describe("Cmd+click navigation and Cmd+hover highlight", () => {
  it("sets allowNonHttpProtocols to false", () => {
    const links = createTerminalLinkController();
    expect(links.linkHandler.allowNonHttpProtocols).toBe(false);
  });

  it("ignores plain left-click and plain hover so normal selection and focus never misfire", async () => {
    const lines = [makeLine(makeCellsFromText("Open https://example.com/plain now"), false, 40)];
    const fake = createFakeTerminal(lines, { withCore: true, cols: 40, rows: 10 });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    // Move over the URL without Cmd (col 8 => x = 10 + 75 = 85, row 1 => y = 20 + 10 = 30).
    fake.element.dispatch("mousemove", makeMouseEvent({ clientX: 85, clientY: 30 }) as unknown as Record<string, unknown>);
    expect(fake.element.classList.contains("helm-terminal-link-pointer")).toBe(false);
    expect(fake.screenElement.querySelector(".helm-terminal-link-highlight")).toBeNull();
    const tip = fake.element.children.find((child) => child.className === "xterm-hover");
    expect(tip?.style.display ?? "none").toBe("none");

    // Plain click does not open link even after waiting.
    const down = makeMouseEvent({ clientX: 85, clientY: 30, metaKey: false });
    fake.element.dispatch("mousedown", down as unknown as Record<string, unknown>, true);
    fakeWindow.dispatch("mouseup", makeMouseEvent({ clientX: 85, clientY: 30, metaKey: false }) as unknown as Record<string, unknown>, true);
    links.linkHandler.activate(down, "https://example.com/plain", { start: { x: 6, y: 1 }, end: { x: 30, y: 1 } });

    await vi.advanceTimersByTimeAsync(350);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    links.dispose();
  });

  it("opens on the very first Cmd+click in capture phase, intercepts selection, and tolerates micro-jitter or rapid repeat clicks", async () => {
    const lines = [makeLine(makeCellsFromText("See https://example.com/first-click ok"), false, 45)];
    const fake = createFakeTerminal(lines, { withCore: true, cols: 45, rows: 10, initialSelection: true });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    // Click directly on the URL WITHOUT prior mousemove (e.g. after scroll or from unfocused pane),
    // with detail: 2 and an existing terminal selection.
    const cmdDown = {
      ...makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true, detail: 2 }),
      preventDefault,
      stopPropagation,
    };
    fake.element.dispatch("mousedown", cmdDown as unknown as Record<string, unknown>, true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    // Active pressed highlight is shown immediately on mousedown.
    const activeBox = fake.screenElement.querySelector(".helm-terminal-link-highlight");
    expect(activeBox?.classList.contains("is-active")).toBe(true);

    // 5px trackpad jitter during click + releasing Cmd slightly before mouseup still opens immediately!
    fakeWindow.dispatch("mousemove", makeMouseEvent({ clientX: 90, clientY: 30, metaKey: true }) as unknown as Record<string, unknown>, true);
    fakeWindow.dispatch("keyup", { key: "Meta", metaKey: false, altKey: false, shiftKey: false, ctrlKey: false }, true);
    const upEvent = makeMouseEvent({ clientX: 90, clientY: 30, metaKey: false });
    fakeWindow.dispatch("mouseup", upEvent as unknown as Record<string, unknown>, true);

    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/first-click");

    // Passing the same mouseup event into linkHandler.activate does not double-open.
    links.linkHandler.activate(upEvent, "https://example.com/first-click", { start: { x: 5, y: 1 }, end: { x: 35, y: 1 } });
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);

    links.dispose();
  });

  it("suppresses Cmd+drag when pointer moves farther than 8px before mouseup", async () => {
    const lines = [makeLine(makeCellsFromText("See https://example.com/drag-cancel ok"), false, 45)];
    const fake = createFakeTerminal(lines, { withCore: true, cols: 45, rows: 10 });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const cmdDown = {
      ...makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true }),
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    fake.element.dispatch("mousedown", cmdDown as unknown as Record<string, unknown>, true);
    // Out-and-back drag of 12px (> 8px).
    fakeWindow.dispatch("mousemove", makeMouseEvent({ clientX: 97, clientY: 30, metaKey: true }) as unknown as Record<string, unknown>, true);
    fakeWindow.dispatch("mousemove", makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true }) as unknown as Record<string, unknown>, true);
    const up = makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true });
    fakeWindow.dispatch("mouseup", up as unknown as Record<string, unknown>, true);

    expect(mocks.openExternal).not.toHaveBeenCalled();

    // Fallback activate() also respects drag distance across microtask checkpoint.
    await Promise.resolve();
    links.linkHandler.activate(up, "https://example.com/drag-cancel", { start: { x: 5, y: 1 }, end: { x: 35, y: 1 } });
    expect(mocks.openExternal).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(0);
    links.dispose();
  });

  it("highlights wrapped multi-line links reactively when pressing and releasing Cmd while hovering", () => {
    const lines = [
      makeLine(makeCellsFromText("See https://example.com/a"), false, 25),
      makeLine(makeCellsFromText("bcdef/ghijk done"), true, 25),
    ];
    const fake = createFakeTerminal(lines, { withCore: true, cols: 25, rows: 5, cellWidth: 10, cellHeight: 20 });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    // Hover over row 1 URL without Cmd -> no highlight yet.
    fake.element.dispatch("mousemove", makeMouseEvent({ clientX: 85, clientY: 30, metaKey: false }) as unknown as Record<string, unknown>);
    expect(fake.element.classList.contains("helm-terminal-link-pointer")).toBe(false);
    expect(fake.screenElement.querySelector(".helm-terminal-link-highlight")).toBeNull();

    // Press Cmd while cursor stays stationary -> both wrapped rows highlight immediately!
    fakeWindow.dispatch("keydown", { key: "Meta", metaKey: true, altKey: false, shiftKey: false, ctrlKey: false }, true);
    expect(fake.element.classList.contains("helm-terminal-link-pointer")).toBe(true);
    const layer = fake.screenElement.querySelector(".helm-terminal-link-highlight-layer");
    expect(layer?.style.display).toBe("block");
    expect(layer?.children).toHaveLength(2);
    // Row 1: cols 5..25 => left=40px, top=0px, width=210px, height=20px
    expect(layer?.children[0].style.left).toBe("40px");
    expect(layer?.children[0].style.top).toBe("0px");
    expect(layer?.children[0].style.width).toBe("210px");
    // Row 2: cols 1..11 => left=0px, top=20px, width=110px, height=20px
    expect(layer?.children[1].style.left).toBe("0px");
    expect(layer?.children[1].style.top).toBe("20px");
    expect(layer?.children[1].style.width).toBe("110px");

    const tip = fake.element.children.find((child) => child.className === "xterm-hover");
    expect(tip?.style.display).toBe("flex");
    expect(tip?.children[0].textContent).toBe("https://example.com/abcdef/ghijk");
    expect(tip?.children[1].textContent).toBe("⌘ 点击打开");

    // Releasing Cmd clears highlight, pointer cursor, and tooltip immediately.
    fakeWindow.dispatch("keyup", { key: "Meta", metaKey: false, altKey: false, shiftKey: false, ctrlKey: false }, true);
    expect(fake.element.classList.contains("helm-terminal-link-pointer")).toBe(false);
    expect(layer?.style.display).toBe("none");
    expect(tip?.style.display).toBe("none");

    // Re-activate and test blur / detach / dispose cleanup.
    fakeWindow.dispatch("keydown", { key: "Meta", metaKey: true, altKey: false, shiftKey: false, ctrlKey: false }, true);
    expect(layer?.style.display).toBe("block");
    fakeWindow.dispatch("blur", {});
    expect(layer?.style.display).toBe("none");

    fake.element.dispatch("mousemove", makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true }) as unknown as Record<string, unknown>);
    expect(layer?.style.display).toBe("block");
    links.onDetach();
    expect(layer?.style.display).toBe("none");
    expect(fake.element.classList.contains("helm-terminal-link-pointer")).toBe(false);

    links.dispose();
    expect(fake.element.children.filter((c) => c.className === "xterm-hover")).toHaveLength(0);
    expect(fake.screenElement.querySelector(".helm-terminal-link-highlight-layer")).toBeNull();
    expect(fake.disposedProviders).toHaveLength(1);
  });

  it("ignores non-primary buttons and extra modifier combinations in activate()", () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);
    const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };

    for (const override of [
      { metaKey: false },
      { metaKey: true, button: 1 },
      { metaKey: true, button: 2 },
      { metaKey: true, altKey: true },
      { metaKey: true, shiftKey: true },
      { metaKey: true, ctrlKey: true },
    ]) {
      const ev = makeMouseEvent(override);
      links.linkHandler.activate(ev, "https://example.com/skip", range);
    }

    expect(mocks.openExternal).not.toHaveBeenCalled();
    links.dispose();
  });

  it("opens multi-row OSC 8 links on first Cmd+click and highlights all spanned rows", () => {
    const uri = "https://example.com/oauth/device?code=xyz";
    const lines = [
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("https://example.com/", 7)], false, 30),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("oauth/device?code=xyz", 7)], false, 30),
    ];
    const oscLinks = new Map([[7, { id: "auth-1", uri }]]);
    const fake = createFakeTerminal(lines, {
      withCore: true,
      oscLinks,
      cols: 30,
      rows: 5,
      cellWidth: 10,
      cellHeight: 20,
    });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    // Cmd+hover on row 2 col 5 => x = 10 + 45 = 55, y = 20 + 25 = 45.
    fake.element.dispatch("mousemove", makeMouseEvent({ clientX: 55, clientY: 45, metaKey: true }) as unknown as Record<string, unknown>);
    const layer = fake.screenElement.querySelector(".helm-terminal-link-highlight-layer");
    expect(layer?.style.display).toBe("block");
    expect(layer?.children).toHaveLength(2);

    // Cmd+click opens immediately.
    fake.element.dispatch(
      "mousedown",
      { ...makeMouseEvent({ clientX: 55, clientY: 45, metaKey: true }), preventDefault: vi.fn(), stopPropagation: vi.fn() },
      true,
    );
    fakeWindow.dispatch("mouseup", makeMouseEvent({ clientX: 55, clientY: 45, metaKey: true }) as unknown as Record<string, unknown>, true);
    expect(mocks.openExternal).toHaveBeenCalledWith(uri);
    links.dispose();
  });
});

describe("plain-text wrapped URL link provider", () => {
  function queryLinks(lines: IBufferLine[], row: number): ILink[] | undefined {
    const fake = createFakeTerminal(lines);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);
    let result: ILink[] | undefined;
    fake.registeredProviders[0].provideLinks(row, (items) => {
      result = items;
    });
    links.dispose();
    return result;
  }

  it("joins soft-wrapped URLs across multiple lines and preserves balanced parens", () => {
    const lines = [
      makeLine(makeCellsFromText("See (https://example.com/"), false, 25),
      makeLine(makeCellsFromText("wiki/Foo_(bar)?a=1&b=2#xy"), true, 25),
      makeLine(makeCellsFromText(")."), true, 25),
    ];

    const result = queryLinks(lines, 2);
    expect(result).toHaveLength(1);
    expect(result?.[0].text).toBe("https://example.com/wiki/Foo_(bar)?a=1&b=2#xy");
    expect(result?.[0].range).toEqual({
      start: { x: 6, y: 1 },
      end: { x: 25, y: 2 },
    });
  });

  it("joins a 3-line soft-wrapped URL across every row", () => {
    const lines = [
      makeLine(makeCellsFromText("See (https://example.com/"), false, 25),
      makeLine(makeCellsFromText("wiki/Foo_(bar)?a=1&b=2#xy"), true, 25),
      makeLine(makeCellsFromText("z)."), true, 25),
    ];

    const result = queryLinks(lines, 3);
    expect(result).toHaveLength(1);
    expect(result?.[0].text).toBe("https://example.com/wiki/Foo_(bar)?a=1&b=2#xyz");
    expect(result?.[0].range).toEqual({
      start: { x: 6, y: 1 },
      end: { x: 1, y: 3 },
    });
  });

  it("computes accurate cell coordinates with CJK double-width characters", () => {
    const lines = [makeLine(makeCellsFromText("中文 https://example.com/路径!"), false)];
    const result = queryLinks(lines, 1);
    expect(result).toHaveLength(1);
    // "中文 " occupies cols 1-5 (2+2+1), URL starts at col 6 and ends at col 29 ("路"=26-27, "径"=28-29).
    expect(result?.[0].text).toBe("https://example.com/%E8%B7%AF%E5%BE%84");
    expect(result?.[0].range).toEqual({
      start: { x: 6, y: 1 },
      end: { x: 29, y: 1 },
    });
  });

  it("does not join hard-wrapped plain-text lines and stops at TUI box-drawing borders", () => {
    const lines = [
      makeLine(makeCellsFromText("https://example.com/part1"), false),
      makeLine(makeCellsFromText("/part2"), false),
      makeLine(makeCellsFromText("│https://example.com/in-box│"), false),
    ];
    expect(queryLinks(lines, 1)?.[0].text).toBe("https://example.com/part1");
    expect(queryLinks(lines, 2)).toBeUndefined();
    expect(queryLinks(lines, 3)?.[0].text).toBe("https://example.com/in-box");
  });
});

describe("multi-row OSC 8 link expander", () => {
  function runOscQuery(
    lines: IBufferLine[],
    oscLinks: Map<number, { id?: string; uri: string }>,
    row: number,
    baseLink: ILink,
    withCore = true,
    circularWrap = false,
  ) {
    const original = vi.fn((_y: number, cb: (items: ILink[] | undefined) => void) => cb([baseLink]));
    const fake = createFakeTerminal(lines, { withCore, circularWrap, oscLinks, oscProvideLinks: original });
    const links = createTerminalLinkController();
    fake.terminal.options.linkHandler = links.linkHandler;
    links.attach(fake.terminal);

    let out: ILink[] | undefined;
    fake.oscProvider?.provideLinks(row, (items) => {
      out = items;
    });

    return { links, fake, original, out };
  }

  it("expands links sharing the same numeric urlId (including id=) across hard-wrapped rows and restores on dispose", () => {
    const uri = "https://example.com/oauth/authorize?code=abc123";
    const lines = [
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("https://example.com/", 7)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("oauth/authorize?code", 7)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("=abc123", 7)], false),
    ];
    const oscLinks = new Map([[7, { id: "auth-1", uri }]]);
    const baseLink: ILink = {
      text: uri,
      range: { start: { x: 3, y: 1 }, end: { x: 22, y: 1 } },
      activate: () => {},
    };

    const { links, fake, original, out } = runOscQuery(lines, oscLinks, 1, baseLink);
    expect(out?.[0].range).toEqual({
      start: { x: 3, y: 1 },
      end: { x: 9, y: 3 },
    });

    links.dispose();
    expect(fake.oscProvider?.provideLinks).toBe(original);
  });

  it("cancels active Cmd press on onDetach()", async () => {
    const lines = [makeLine(makeCellsFromText("See https://example.com/detach-click ok"), false, 45)];
    const fake = createFakeTerminal(lines, { withCore: true, cols: 45, rows: 5 });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const event = {
      ...makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true }),
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    fake.element.dispatch("mousedown", event as unknown as Record<string, unknown>, true);
    links.onDetach();
    fakeWindow.dispatch("mouseup", makeMouseEvent({ clientX: 85, clientY: 30, metaKey: true }) as unknown as Record<string, unknown>, true);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    links.dispose();
  });

  it("expands per-row re-emitted OSC 8 URLs with identical indentation and full trimmed length", () => {
    const uri = "https://example.com/login/device?state=xyz789";
    const lines = [
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("https://example.com/", 1)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("login/device?state=x", 2)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("yz789", 3)], false),
    ];
    const oscLinks = new Map([
      [1, { uri }],
      [2, { uri }],
      [3, { uri }],
    ]);
    const baseLink: ILink = {
      text: uri,
      range: { start: { x: 3, y: 2 }, end: { x: 22, y: 2 } },
      activate: () => {},
    };

    const { links, out } = runOscQuery(lines, oscLinks, 2, baseLink);
    expect(out?.[0].range).toEqual({
      start: { x: 3, y: 1 },
      end: { x: 7, y: 3 },
    });
    links.dispose();
  });

  it("does not merge unrelated stacked links with the same URI", () => {
    const uri = "https://example.com/auth";
    const lines = [
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("-> Click here", 1)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("-> Click here", 2)], false),
    ];
    const oscLinks = new Map([
      [1, { uri }],
      [2, { uri }],
    ]);
    const baseLink: ILink = {
      text: uri,
      range: { start: { x: 3, y: 1 }, end: { x: 15, y: 1 } },
      activate: () => {},
    };

    const { links, out } = runOscQuery(lines, oscLinks, 1, baseLink);
    expect(out?.[0].range).toEqual({ start: { x: 3, y: 1 }, end: { x: 15, y: 1 } });
    links.dispose();
  });

  it("does not wrap around CircularList bounds when hovering row 1 or row length", () => {
    const uri = "https://example.com/wrap-guard";
    const lines = [
      makeLine(makeCellsFromText("https://example.com/", 9), false),
      makeLine(makeCellsFromText("middle line", 0), false),
      makeLine(makeCellsFromText("wrap-guard", 9), false),
    ];
    const oscLinks = new Map([[9, { uri }]]);

    const top = runOscQuery(
      lines,
      oscLinks,
      1,
      { text: uri, range: { start: { x: 1, y: 1 }, end: { x: 20, y: 1 } }, activate: () => {} },
      true,
      true,
    );
    expect(top.out?.[0].range).toEqual({ start: { x: 1, y: 1 }, end: { x: 20, y: 1 } });
    top.links.dispose();

    const bottom = runOscQuery(
      lines,
      oscLinks,
      3,
      { text: uri, range: { start: { x: 1, y: 3 }, end: { x: 10, y: 3 } }, activate: () => {} },
      true,
      true,
    );
    expect(bottom.out?.[0].range).toEqual({ start: { x: 1, y: 3 }, end: { x: 10, y: 3 } });
    bottom.links.dispose();
  });

  it("reads the active alternate screen buffer dynamically after switching buffers", () => {
    const uri = "https://example.com/alt-screen-oauth?state=123";
    const normalLines = [makeLine(makeCellsFromText("normal prompt"), false)];
    const altLines = [
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("https://example.com/", 12)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("alt-screen-oauth?sta", 12)], false),
      makeLine([...makeCellsFromText("  "), ...makeCellsFromText("te=123", 12)], false),
    ].map(makeInternalLine);
    const oscLinks = new Map([[12, { uri }]]);
    const baseLink: ILink = {
      text: uri,
      range: { start: { x: 3, y: 1 }, end: { x: 22, y: 1 } },
      activate: () => {},
    };
    const original = vi.fn((_y: number, cb: (items: ILink[] | undefined) => void) => cb([baseLink]));
    const fake = createFakeTerminal(normalLines, { withCore: true, oscLinks, oscProvideLinks: original });
    const links = createTerminalLinkController();
    fake.terminal.options.linkHandler = links.linkHandler;
    links.attach(fake.terminal);

    // Switch _bufferService.buffer from normal to alternate buffer after attach().
    const core = (fake.terminal as unknown as {
      _core: { _bufferService: { buffer: { lines: { length: number; get(i: number): unknown } } } };
    })._core;
    core._bufferService.buffer = {
      lines: {
        length: altLines.length,
        get: (i: number) => altLines[i],
      },
    };

    let out: ILink[] | undefined;
    fake.oscProvider?.provideLinks(1, (items) => {
      out = items;
    });
    expect(out?.[0].range).toEqual({
      start: { x: 3, y: 1 },
      end: { x: 8, y: 3 },
    });
    links.dispose();
  });

  it("falls back silently when xterm _core internals are missing", () => {
    const uri = "https://example.com/fallback";
    const baseLink: ILink = {
      text: uri,
      range: { start: { x: 1, y: 1 }, end: { x: 10, y: 1 } },
      activate: () => {},
    };
    const { links, out } = runOscQuery([], new Map(), 1, baseLink, false);
    expect(out?.[0].range).toEqual(baseLink.range);
    links.dispose();
  });

  it("splits comma-chained URLs, strips TUI block borders and backslashes, and filters links per row", () => {
    const lines = [
      makeLine(makeCellsFromText('▌https://a.example.com,https://b.example.com\\▌'), false, 60),
      makeLine(makeCellsFromText("next https://c.example.com/row2"), true, 60),
    ];
    const fake = createFakeTerminal(lines, { withCore: true, cols: 60, rows: 5 });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    let row1Links: ILink[] | undefined;
    fake.registeredProviders[0].provideLinks(1, (items) => {
      row1Links = items;
    });
    expect(row1Links?.map((item) => item.text)).toEqual([
      "https://a.example.com/",
      "https://b.example.com/",
    ]);

    let row2Links: ILink[] | undefined;
    fake.registeredProviders[0].provideLinks(2, (items) => {
      row2Links = items;
    });
    expect(row2Links?.map((item) => item.text)).toEqual(["https://c.example.com/row2"]);

    links.dispose();
  });
});
