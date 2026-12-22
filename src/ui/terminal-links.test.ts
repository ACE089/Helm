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
  rect = { left: 10, top: 20, width: 400, height: 200 };

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  appendChild(child: FakeElement) {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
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
  } = {},
) {
  let selection = options.initialSelection ?? false;
  const element = new FakeElement();
  const selectionListeners: Array<() => void> = [];
  const scrollListeners: Array<() => void> = [];
  const resizeListeners: Array<() => void> = [];
  const registeredProviders: ILinkProvider[] = [];
  const disposedProviders: ILinkProvider[] = [];

  const oscProvider = options.oscProvideLinks
    ? { provideLinks: options.oscProvideLinks }
    : undefined;
  const internalLines = lines.map(makeInternalLine);

  const terminal = {
    element: element as unknown as HTMLElement,
    options: {} as { linkHandler?: Terminal["options"]["linkHandler"] },
    buffer: {
      active: {
        length: lines.length,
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
    ...(options.withCore && oscProvider
      ? {
          _core: {
            _linkProviderService: { linkProviders: [oscProvider] },
            _oscLinkService: {
              getLinkData: (id: number) => options.oscLinks?.get(id),
            },
            _bufferService: {
              buffer: {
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
    oscProvider,
    registeredProviders,
    disposedProviders,
    setSelection(next: boolean) {
      selection = next;
      for (const cb of selectionListeners) cb();
    },
    fireScroll() {
      for (const cb of scrollListeners) cb();
    },
    fireResize() {
      for (const cb of resizeListeners) cb();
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

describe("click guard and hover tooltip", () => {
  it("sets allowNonHttpProtocols to false", () => {
    const links = createTerminalLinkController();
    expect(links.linkHandler.allowNonHttpProtocols).toBe(false);
  });

  it("delays plain left-click and opens after 240ms", async () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const event = makeMouseEvent();
    fake.element.dispatch("mousedown", event as unknown as Record<string, unknown>, true);
    links.linkHandler.activate(event, "https://example.com/plain", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });

    expect(mocks.openExternal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(239);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/plain");

    links.dispose();
  });

  it("cancels pending plain click on second mousedown (double-click)", async () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const click1 = makeMouseEvent({ detail: 1 });
    fake.element.dispatch("mousedown", click1 as unknown as Record<string, unknown>, true);
    links.linkHandler.activate(click1, "https://example.com/dbl", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });

    await vi.advanceTimersByTimeAsync(100);
    const click2 = makeMouseEvent({ detail: 2 });
    fake.element.dispatch("mousedown", click2 as unknown as Record<string, unknown>, true);
    links.linkHandler.activate(click2, "https://example.com/dbl", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });

    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    links.dispose();
  });

  it("suppresses out-and-back drag (>4px) even when document calls stopImmediatePropagation()", async () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    // Simulate SelectionService._handleMouseMove on document stopping propagation to bubble window listeners.
    const dispatchDocumentMove = (clientX: number, clientY: number) => {
      let stopped = false;
      const moveEvent = {
        clientX,
        clientY,
        stopImmediatePropagation() {
          stopped = true;
        },
      };
      fakeWindow.dispatch("mousemove", moveEvent, true);
      if (stopped) return;
      moveEvent.stopImmediatePropagation();
      if (!stopped) fakeWindow.dispatch("mousemove", moveEvent, false);
    };

    const down = makeMouseEvent({ clientX: 50, clientY: 60 });
    fake.element.dispatch("mousedown", down as unknown as Record<string, unknown>, true);
    dispatchDocumentMove(60, 60);
    dispatchDocumentMove(50, 60);

    // Plain click: pointerState must survive microtask checkpoint between native capture mouseup and Linkifier activate().
    fakeWindow.dispatch("mouseup", {}, true);
    await Promise.resolve();
    links.linkHandler.activate(down, "https://example.com/drag-plain", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // Verify macrotask timer clears pointerState once mouseup completes.
    await vi.advanceTimersByTimeAsync(0);

    // Cmd+click out-and-back drag (also flush microtask before activate)
    const cmdDown = makeMouseEvent({ clientX: 50, clientY: 60, metaKey: true });
    fake.element.dispatch("mousedown", cmdDown as unknown as Record<string, unknown>, true);
    dispatchDocumentMove(60, 60);
    dispatchDocumentMove(50, 60);
    fakeWindow.dispatch("mouseup", {}, true);
    await Promise.resolve();
    links.linkHandler.activate(cmdDown, "https://example.com/drag-cmd", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    expect(mocks.openExternal).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(0);
    links.dispose();
  });

  it("keeps hadSelectionOnMouseDown across microtask checkpoint before activate()", async () => {
    const fake = createFakeTerminal([], { initialSelection: true });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const plainDown = makeMouseEvent();
    fake.element.dispatch("mousedown", plainDown as unknown as Record<string, unknown>, true);
    fake.setSelection(false);
    fakeWindow.dispatch("mouseup", {}, true);
    await Promise.resolve();
    links.linkHandler.activate(plainDown, "https://example.com/clear-microtask", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // After macrotask clears pointerState, a fresh click without prior selection opens normally.
    const freshDown = makeMouseEvent();
    fake.element.dispatch("mousedown", freshDown as unknown as Record<string, unknown>, true);
    links.linkHandler.activate(freshDown, "https://example.com/fresh", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    await vi.advanceTimersByTimeAsync(240);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/fresh");
    links.dispose();
  });

  it("suppresses plain click when dismissing an existing selection, while Cmd+click opens immediately", async () => {
    const fake = createFakeTerminal([], { initialSelection: true });
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const plainDown = makeMouseEvent();
    fake.element.dispatch("mousedown", plainDown as unknown as Record<string, unknown>, true);
    // Simulate SelectionService._handleSingleClick clearing selection before mouseup.
    fake.setSelection(false);
    links.linkHandler.activate(plainDown, "https://example.com/clear", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.openExternal).not.toHaveBeenCalled();

    fake.setSelection(true);
    const cmdDown = makeMouseEvent({ metaKey: true });
    fake.element.dispatch("mousedown", cmdDown as unknown as Record<string, unknown>, true);
    fake.setSelection(false);
    links.linkHandler.activate(cmdDown, "https://example.com/cmd", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/cmd");
    links.dispose();
  });

  it("ignores active selection and non-primary / modified clicks", async () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);
    const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };

    for (const override of [
      { button: 1 },
      { button: 2 },
      { detail: 2 },
      { altKey: true },
      { shiftKey: true },
      { ctrlKey: true },
    ]) {
      const ev = makeMouseEvent(override);
      fake.element.dispatch("mousedown", ev as unknown as Record<string, unknown>, true);
      links.linkHandler.activate(ev, "https://example.com/skip", range);
    }

    fake.setSelection(true);
    const selEvent = makeMouseEvent();
    links.linkHandler.activate(selEvent, "https://example.com/sel", range);

    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    links.dispose();
  });

  it("shows clamped .xterm-hover tooltip and hides on leave, scroll, resize, detach, and dispose", () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);
    const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };

    links.linkHandler.hover?.(makeMouseEvent({ clientX: 400, clientY: 215 }), "https://example.com/hover", range);
    const tip = fake.element.children.find((child) => child.className === "xterm-hover");
    expect(tip).toBeDefined();
    expect(tip?.textContent).toBe("https://example.com/hover");
    expect(tip?.style.pointerEvents).toBe("none");
    expect(tip?.style.display).toBe("block");
    expect(Number.parseFloat(tip?.style.left ?? "0")).toBeLessThanOrEqual(400 - 180 - 4);

    links.linkHandler.leave?.(makeMouseEvent(), "https://example.com/hover", range);
    expect(tip?.style.display).toBe("none");

    links.linkHandler.hover?.(makeMouseEvent(), "https://example.com/scroll", range);
    fake.fireScroll();
    expect(tip?.style.display).toBe("none");

    links.linkHandler.hover?.(makeMouseEvent(), "https://example.com/resize", range);
    fake.fireResize();
    expect(tip?.style.display).toBe("none");

    links.linkHandler.hover?.(makeMouseEvent(), "https://example.com/detach", range);
    links.onDetach();
    expect(tip?.style.display).toBe("none");

    links.dispose();
    expect(fake.element.children).toHaveLength(0);
    expect(fake.disposedProviders).toHaveLength(1);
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

  it("does not join hard-wrapped plain-text lines", () => {
    const lines = [
      makeLine(makeCellsFromText("https://example.com/part1"), false),
      makeLine(makeCellsFromText("/part2"), false),
    ];
    expect(queryLinks(lines, 1)?.[0].text).toBe("https://example.com/part1");
    expect(queryLinks(lines, 2)).toBeUndefined();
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

  it("cancels pending plain click on onDetach()", async () => {
    const fake = createFakeTerminal([]);
    const links = createTerminalLinkController();
    links.attach(fake.terminal);

    const event = makeMouseEvent();
    fake.element.dispatch("mousedown", event as unknown as Record<string, unknown>, true);
    links.linkHandler.activate(event, "https://example.com/detach-click", { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } });
    links.onDetach();
    await vi.advanceTimersByTimeAsync(300);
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
});
