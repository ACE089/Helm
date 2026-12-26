import { afterEach, describe, expect, it, vi } from "vitest";
import type { ILinkHandler, Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";

vi.mock("./terminal-links", () => ({
  createTerminalLinkController: () => ({
    linkHandler: { activate: vi.fn() },
    attach: vi.fn(),
    onDetach: vi.fn(),
    dispose: vi.fn(),
  }),
}));

import {
  applyTerminalFont,
  detachTerminalScreen,
  fitTerminal,
  initializeCursor,
  parseCssColor,
  refreshCursorRow,
  shouldFocusTerminalFromPadding,
  TERMINAL_THEME_ATTRS,
  terminalOptions,
  terminalTheme,
} from "./TerminalPane";

async function readStylesCss(): Promise<string> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string;
  };
  return fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("terminalOptions", () => {
  it("uses steady high-visibility cursor defaults and macOS option selection", () => {
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: (name: string) => (name === "--canvas" ? "#151518" : "#ececef"),
    }));
    const linkHandler: ILinkHandler = { activate: vi.fn() };
    const options = terminalOptions(linkHandler);
    expect(options).toMatchObject({
      allowTransparency: true,
      cursorBlink: false,
      cursorStyle: "block",
      cursorInactiveStyle: "outline",
      cursorWidth: 2,
      macOptionClickForcesSelection: true,
      minimumContrastRatio: 4.5,
      scrollback: 5000,
      linkHandler,
      theme: {
        background: "#151518",
        foreground: "#ececef",
        cursor: "#ececef",
        cursorAccent: "#151518",
      },
    });
  });

  it("converts translucent liquid glass canvas tokens into transparent xterm hex with opaque cursor accent", () => {
    for (const canvas of [
      "rgb(255 255 255 / 0.78)",
      "rgb(255 255 255 / 0.58)",
      "rgba(255, 255, 255, 0.78)",
      "#ffffff94",
    ]) {
      vi.stubGlobal("document", {
        documentElement: { dataset: { theme: "light", material: "glass", nativeGlass: "true" } },
      });
      vi.stubGlobal("getComputedStyle", () => ({
        getPropertyValue: (name: string) => (name === "--canvas" ? canvas : "#141517"),
      }));
      expect(terminalTheme()).toEqual({
        background: "#ffffff00",
        foreground: "#141517",
        cursor: "#141517",
        cursorAccent: "#ffffff",
        selectionBackground: "#528bff55",
      });
    }

    for (const canvas of ["rgb(20 20 20 / 0.78)", "#141414c7"]) {
      vi.stubGlobal("document", {
        documentElement: { dataset: { theme: "dark", material: "glass" } },
      });
      vi.stubGlobal("getComputedStyle", () => ({
        getPropertyValue: (name: string) => (name === "--canvas" ? canvas : "#ededed"),
      }));
      expect(terminalTheme()).toEqual({
        background: "#14141400",
        foreground: "#ededed",
        cursor: "#ededed",
        cursorAccent: "#141414",
        selectionBackground: "#528bff55",
      });
    }
  });

  it("preserves opaque canvas colors under reduced transparency and observes material attributes", () => {
    vi.stubGlobal("document", {
      documentElement: { dataset: { theme: "light", material: "glass" } },
    });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: (name: string) => (name === "--canvas" ? "#fff" : "#141517"),
    }));
    expect(terminalTheme()).toMatchObject({
      background: "#ffffff",
      cursorAccent: "#ffffff",
    });
    expect(TERMINAL_THEME_ATTRS).toEqual(["data-theme", "data-material", "data-native-glass"]);
  });

  it("parses hex, modern CSS Color 4 rgb(), and comma rgba() tokens safely", () => {
    expect(parseCssColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor("#ffffff80")).toEqual({ r: 255, g: 255, b: 255, a: 0x80 / 255 });
    expect(parseCssColor("rgb(255 255 255 / 50%)")).toEqual({ r: 255, g: 255, b: 255, a: 0.5 });
    expect(parseCssColor("rgba(20, 20, 20, 0.78)")).toEqual({ r: 20, g: 20, b: 20, a: 0.78 });
    expect(parseCssColor("var(--unresolved)")).toBeNull();
  });

  it("clears xterm-viewport's default black fill so fractional bottom rows and glass sheets stay clean", async () => {
    const css = await readStylesCss();
    expect(css).toMatch(
      /\.helm-terminal\s+\.xterm\s+\.xterm-viewport\s*\{[^}]*background-color:\s*transparent\s*!important;/,
    );
  });
});

describe("initializeCursor", () => {
  it("marks cursor initialized when core service is present and safely no-ops otherwise", () => {
    const coreService = { isCursorInitialized: false };
    initializeCursor({ _core: { coreService } } as unknown as Terminal);
    expect(coreService.isCursorInitialized).toBe(true);
    expect(() => initializeCursor({} as Terminal)).not.toThrow();
  });
});

describe("fitTerminal", () => {
  it("resizes without calling fit.fit() only when proposed dimensions are valid and changed", () => {
    const term = { cols: 80, rows: 24, resize: vi.fn() } as unknown as Terminal;
    const fitFn = vi.fn();
    const fit = {
      fit: fitFn,
      proposeDimensions: vi.fn<() => { cols: number; rows: number } | undefined>()
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce({ cols: 0, rows: 24 })
        .mockReturnValueOnce({ cols: 80, rows: 0 })
        .mockReturnValueOnce({ cols: 80, rows: 24 })
        .mockReturnValueOnce({ cols: 100, rows: 30 }),
    } as unknown as FitAddon;

    expect(fitTerminal(term, fit)).toBe(false);
    expect(fitTerminal(term, fit)).toBe(false);
    expect(fitTerminal(term, fit)).toBe(false);
    expect(fitTerminal(term, fit)).toBe(false);
    expect(term.resize).not.toHaveBeenCalled();

    expect(fitTerminal(term, fit)).toBe(true);
    expect(term.resize).toHaveBeenCalledExactlyOnceWith(100, 30);
    expect(fitFn).not.toHaveBeenCalled();
  });
});

describe("refreshCursorRow", () => {
  it("refreshes the cursor viewport row at bottom and when scrolled up in range, skipping off-screen", () => {
    const makeTerm = (baseY: number, cursorY: number, viewportY: number, rows = 24) => ({
      rows,
      buffer: { active: { baseY, cursorY, viewportY } },
      refresh: vi.fn(),
    });

    const atBottom = makeTerm(100, 12, 100);
    refreshCursorRow(atBottom as unknown as Terminal);
    expect(atBottom.refresh).toHaveBeenCalledExactlyOnceWith(12, 12);

    const scrolledInView = makeTerm(100, 12, 92);
    refreshCursorRow(scrolledInView as unknown as Terminal);
    expect(scrolledInView.refresh).toHaveBeenCalledExactlyOnceWith(20, 20);

    const scrolledOutBelow = makeTerm(100, 12, 80);
    refreshCursorRow(scrolledOutBelow as unknown as Terminal);
    expect(scrolledOutBelow.refresh).not.toHaveBeenCalled();

    const aboveViewport = makeTerm(10, 0, 15);
    refreshCursorRow(aboveViewport as unknown as Terminal);
    expect(aboveViewport.refresh).not.toHaveBeenCalled();
  });
});

describe("applyTerminalFont", () => {
  it("skips resize and refresh when font family and size are unchanged", () => {
    const term = {
      cols: 80,
      rows: 24,
      options: { fontFamily: "Menlo", fontSize: 13 },
      resize: vi.fn(),
      refresh: vi.fn(),
    } as unknown as Terminal;
    const fit = {
      proposeDimensions: vi.fn(() => ({ cols: 90, rows: 28 })),
    } as unknown as FitAddon;

    expect(applyTerminalFont(term, fit, "Menlo", 13)).toBe(false);
    expect(fit.proposeDimensions).not.toHaveBeenCalled();
    expect(term.resize).not.toHaveBeenCalled();
    expect(term.refresh).not.toHaveBeenCalled();

    expect(applyTerminalFont(term, fit, "Fira Code", 14)).toBe(true);
    expect(term.options.fontFamily).toBe("Fira Code");
    expect(term.options.fontSize).toBe(14);
    expect(term.resize).toHaveBeenCalledExactlyOnceWith(90, 28);
    expect(term.refresh).toHaveBeenCalledExactlyOnceWith(0, 23);
  });
});

describe("detachTerminalScreen", () => {
  it("calls links.onDetach and blurs only when the terminal textarea is focused", () => {
    const order: string[] = [];
    const textarea = {} as Element;
    const term = {
      textarea,
      blur: vi.fn(() => order.push("blur")),
    } as unknown as Terminal;
    const links = { onDetach: vi.fn(() => order.push("detach")) };

    detachTerminalScreen(term, links, {} as Element);
    expect(order).toEqual(["detach"]);
    expect(term.blur).not.toHaveBeenCalled();

    order.length = 0;
    detachTerminalScreen(term, links, textarea);
    expect(order).toEqual(["detach", "blur"]);
    expect(term.blur).toHaveBeenCalledTimes(1);
  });
});

describe("shouldFocusTerminalFromPadding", () => {
  it("focuses only for primary clicks outside xterm and completion menu", () => {
    const xtermNode = { id: "xterm-child" };
    const termElement = {
      contains: (node: unknown) => node === xtermNode || node === termElement,
    } as unknown as HTMLElement;
    const padding = { closest: () => null };
    const menuItem = { closest: (selector: string) => (selector === ".popover-panel" ? {} : null) };
    const menuTextNode = { parentElement: menuItem };

    expect(shouldFocusTerminalFromPadding({ button: 0, target: padding as unknown as EventTarget }, termElement)).toBe(true);
    expect(shouldFocusTerminalFromPadding({ button: 2, target: padding as unknown as EventTarget }, termElement)).toBe(false);
    expect(shouldFocusTerminalFromPadding({ button: 0, target: xtermNode as unknown as EventTarget }, termElement)).toBe(false);
    expect(shouldFocusTerminalFromPadding({ button: 0, target: menuItem as unknown as EventTarget }, termElement)).toBe(false);
    expect(shouldFocusTerminalFromPadding({ button: 0, target: menuTextNode as unknown as EventTarget }, termElement)).toBe(false);
    expect(shouldFocusTerminalFromPadding({ button: 0, target: padding as unknown as EventTarget }, undefined)).toBe(false);
  });
});
