import { useLayoutEffect, useRef, useState } from "react";
import { Terminal, type ILinkHandler, type ITerminalOptions } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { attachCompletionMenu, TerminalCompletionMenu, type CompletionMenu } from "./TerminalCompletionMenu";
import { attachTerminalEditing } from "./terminal-editing";
import { createTerminalLinkController, type TerminalLinkController } from "./terminal-links";
import { codeFamily } from "../typography";
import { useApp } from "../app-store";
import { bridge, type TerminalSession } from "../bridge";
import { msg } from "../locale";

interface TerminalProps {
  mainId: string;
  tabId: string;
  cwd: string;
}

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function rgbHex(r: number, g: number, b: number): string {
  const hex = (channel: number) => clampByte(channel).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function parseCssColor(raw: string): RgbaColor | null {
  const value = raw.trim();
  if (/^#[\da-f]{3,4}$/i.test(value)) {
    const r = parseInt(value[1] + value[1], 16);
    const g = parseInt(value[2] + value[2], 16);
    const b = parseInt(value[3] + value[3], 16);
    const a = value.length === 5 ? parseInt(value[4] + value[4], 16) / 255 : 1;
    return { r, g, b, a };
  }
  if (/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)) {
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    const a = value.length === 9 ? parseInt(value.slice(7, 9), 16) / 255 : 1;
    return { r, g, b, a };
  }
  const rgbMatch = value.match(
    /^rgba?\(\s*([^\s,/]+)\s*(?:,\s*|\s+)([^\s,/]+)\s*(?:,\s*|\s+)([^\s,/)]+)\s*(?:(?:,\s*|\/\s*)([^\s)]+)\s*)?\)$/i,
  );
  if (!rgbMatch) return null;
  const numericToken = /^[+-]?(?:\d+\.?\d*|\.\d+)%?$/;
  const parseChannel = (token: string): number => {
    if (!numericToken.test(token)) return Number.NaN;
    if (token.endsWith("%")) {
      const pct = Number(token.slice(0, -1));
      return clampByte(Math.max(0, Math.min(100, pct)) * 2.55);
    }
    return clampByte(Number(token));
  };
  const parseAlpha = (token: string | undefined): number => {
    if (token === undefined) return 1;
    if (!numericToken.test(token)) return Number.NaN;
    const rawAlpha = token.endsWith("%") ? Number(token.slice(0, -1)) / 100 : Number(token);
    return Math.max(0, Math.min(1, rawAlpha));
  };
  const r = parseChannel(rgbMatch[1]);
  const g = parseChannel(rgbMatch[2]);
  const b = parseChannel(rgbMatch[3]);
  const a = parseAlpha(rgbMatch[4]);
  if ([r, g, b, a].some(Number.isNaN)) return null;
  return { r, g, b, a };
}

export function terminalTheme() {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const dark = root.dataset?.theme === "dark";
  const glass = root.dataset?.material === "glass";
  const rawBackground = styles.getPropertyValue("--canvas").trim();
  const rawForeground = styles.getPropertyValue("--ink").trim();

  const parsedBg = parseCssColor(rawBackground);
  const opaqueBackground = parsedBg
    ? rgbHex(parsedBg.r, parsedBg.g, parsedBg.b)
    : rawBackground || (dark ? "#151518" : "#ffffff");
  const transparentSurface = parsedBg ? parsedBg.a < 1 : glass;
  const background = transparentSurface && /^#[\da-f]{6}$/i.test(opaqueBackground)
    ? `${opaqueBackground}00`
    : opaqueBackground;

  const parsedFg = parseCssColor(rawForeground);
  const foreground = parsedFg
    ? rgbHex(parsedFg.r, parsedFg.g, parsedFg.b)
    : rawForeground || (dark ? "#ececef" : "#14161a");

  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: opaqueBackground,
    selectionBackground: "#528bff55",
  };
}

export const TERMINAL_THEME_ATTRS = ["data-theme", "data-material", "data-native-glass"] as const;

export function terminalOptions(linkHandler: ILinkHandler): ITerminalOptions {
  return {
    allowTransparency: true,
    theme: terminalTheme(),
    fontFamily: codeFamily("system"),
    fontSize: useApp.getState().settings.codeFontSize,
    lineHeight: 1.2,
    cursorBlink: false,
    cursorStyle: "block",
    cursorInactiveStyle: "outline",
    cursorWidth: 2,
    macOptionClickForcesSelection: true,
    minimumContrastRatio: 4.5,
    scrollback: 5000,
    linkHandler,
  };
}

export function initializeCursor(term: Terminal): void {
  const core = (term as { _core?: { coreService?: { isCursorInitialized?: boolean } } })._core;
  if (core?.coreService) core.coreService.isCursorInitialized = true;
}

export function fitTerminal(term: Terminal, fit: FitAddon): boolean {
  const dims = fit.proposeDimensions();
  if (!dims || dims.cols <= 0 || dims.rows <= 0) return false;
  if (dims.cols === term.cols && dims.rows === term.rows) return false;
  term.resize(dims.cols, dims.rows);
  return true;
}

export function refreshCursorRow(term: Terminal): void {
  const active = term.buffer.active;
  const row = active.baseY + active.cursorY - active.viewportY;
  if (row >= 0 && row < term.rows) term.refresh(row, row);
}

export function applyTerminalFont(
  term: Terminal,
  fit: FitAddon,
  fontFamily: string,
  fontSize: number,
): boolean {
  if (term.options.fontFamily === fontFamily && term.options.fontSize === fontSize) return false;
  term.options.fontFamily = fontFamily;
  term.options.fontSize = fontSize;
  fitTerminal(term, fit);
  term.refresh(0, term.rows - 1);
  return true;
}

export function detachTerminalScreen(
  term: Terminal,
  links: Pick<TerminalLinkController, "onDetach">,
  activeElement: Element | null = document.activeElement,
): void {
  links.onDetach();
  if (activeElement && activeElement === term.textarea) term.blur();
}

export function shouldFocusTerminalFromPadding(
  event: { button: number; target: EventTarget | null },
  termElement: HTMLElement | undefined,
): boolean {
  if (event.button !== 0 || !termElement) return false;
  const target = event.target as {
    closest?: (selector: string) => unknown;
    parentElement?: { closest?: (selector: string) => unknown } | null;
  } | null;
  if (!target || typeof target !== "object") return true;
  if (typeof termElement.contains === "function" && termElement.contains(target as Node)) return false;
  const closest = typeof target.closest === "function"
    ? target.closest.bind(target)
    : typeof target.parentElement?.closest === "function"
      ? target.parentElement.closest.bind(target.parentElement)
      : undefined;
  if (closest?.(".popover-panel")) return false;
  return true;
}

// The workbench unmounts on collapse or chat switch. Keep both the screen and
// the PTY until the owning tab actually disappears from the store.
const screens = new Map<string, ReturnType<typeof createScreen>>();

function createScreen(host: HTMLElement, { mainId, tabId, cwd }: TerminalProps) {
  const links = createTerminalLinkController();
  const term = new Terminal(terminalOptions(links.linkHandler));
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  initializeCursor(term);
  links.attach(term);
  fitTerminal(term, fit);
  const opening = bridge.openTerminal(cwd, term.cols, term.rows);
  const keyHandlers: Array<(event: KeyboardEvent) => boolean> = [];
  term.attachCustomKeyEventHandler((event) => {
    for (const handler of keyHandlers) {
      if (handler(event) === false) return false;
    }
    return true;
  });
  const registerKeyHandler = (handler: (event: KeyboardEvent) => boolean) => {
    keyHandlers.unshift(handler);
    return () => {
      const index = keyHandlers.indexOf(handler);
      if (index >= 0) keyHandlers.splice(index, 1);
    };
  };
  const detachEditing = attachTerminalEditing(term, opening, registerKeyHandler);
  const screen = { term, fit, links, opening, registerKeyHandler };
  screens.set(tabId, screen);

  let disposed = false;
  let ended = false;
  let session: TerminalSession | undefined;
  function finish(error?: unknown) {
    if (ended) return;
    ended = true;
    if (session) void session.close().catch(() => {});
    if (disposed) return;
    term.options.disableStdin = true;
    term.write("\r\n" + (error ? String(error) : msg("终端已退出")) + "\r\n");
  }

  const unsubscribe = useApp.subscribe((state, prev) => {
    const panel = state.rightPanels[mainId];
    if (panel === prev.rightPanels[mainId] || panel?.tabs.some((tab) => tab.id === tabId)) return;
    unsubscribe();
    screens.delete(tabId);
    disposed = true;
    finish();
    detachEditing();
    links.dispose();
    term.dispose();
  });

  // Preserve keystroke order, including input that arrives during shell startup.
  let pending = Promise.resolve();
  term.onData((data) => {
    pending = pending.then(async () => {
      const pty = await opening;
      if (!ended) await pty.write(data);
    }).catch(finish);
  });
  term.onResize(({ cols, rows }) => {
    if (!ended) void session?.resize(cols, rows).catch(finish);
  });

  async function readOutput() {
    const pty = await opening;
    if (disposed) return pty.close();
    session = pty;
    await pty.resize(term.cols, term.rows);
    // Pull the next chunk only after xterm has parsed the previous one. Bytes
    // let xterm decode UTF-8 and escape sequences split across PTY reads.
    while (!ended) {
      const bytes = await pty.read();
      if (ended || !bytes.byteLength) break;
      await new Promise<void>((done) => term.write(new Uint8Array(bytes), done));
    }
    finish();
  }
  void readOutput().catch(finish);
  return screen;
}

export default function TerminalPane({ mainId, tabId, cwd }: TerminalProps) {
  const codeFont = useApp(state => state.settings.codeFont);
  const codeFontSize = useApp(state => state.settings.codeFontSize);
  const [menu, setMenu] = useState<CompletionMenu | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current!;
    const { term, fit, links, opening, registerKeyHandler } = screens.get(tabId) ?? createScreen(host, { mainId, tabId, cwd });
    const element = term.element!;
    if (element.parentElement !== host) host.appendChild(element);
    links.onAttach?.();
    const refreshTheme = () => { term.options.theme = terminalTheme(); };
    const onWindowFocusChange = () => refreshCursorRow(term);
    refreshTheme();
    fitTerminal(term, fit);
    term.refresh(0, term.rows - 1);
    term.focus();
    window.addEventListener("focus", onWindowFocusChange);
    window.addEventListener("blur", onWindowFocusChange);
    const theme = new MutationObserver(refreshTheme);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [...TERMINAL_THEME_ATTRS],
    });
    const resize = new ResizeObserver(() => {
      if (host.clientWidth && host.clientHeight) fitTerminal(term, fit);
    });
    resize.observe(host);
    const detachMenu = attachCompletionMenu(term, opening, host, setMenu, registerKeyHandler);
    return () => {
      detachMenu();
      resize.disconnect();
      theme.disconnect();
      window.removeEventListener("focus", onWindowFocusChange);
      window.removeEventListener("blur", onWindowFocusChange);
      detachTerminalScreen(term, links);
      element.remove();
    };
  }, [mainId, tabId, cwd]);

  // xterm caches cell metrics. Load the face before measuring, without restarting the PTY.
  useLayoutEffect(() => {
    const { term, fit } = screens.get(tabId)!;
    const family = codeFamily(codeFont);
    let cancelled = false;
    const apply = (fontFamily: string) => {
      if (cancelled) return;
      applyTerminalFont(term, fit, fontFamily, codeFontSize);
    };
    void document.fonts.load(`${codeFontSize}px ${family}`, "M0").then(
      () => apply(family),
      () => apply(codeFamily("system")),
    );
    return () => { cancelled = true; };
  }, [tabId, codeFont, codeFontSize]);

  return (
    <div
      className="helm-terminal min-h-0 min-w-0 flex-1 overflow-hidden p-3"
      onMouseDown={(event) => {
        const screen = screens.get(tabId);
        if (!screen || !shouldFocusTerminalFromPadding(event, screen.term.element)) return;
        event.preventDefault();
        screen.term.focus();
      }}
    >
      <div className="relative h-full w-full">
        <div ref={hostRef} className="h-full w-full" role="region" aria-label={msg("终端")} />
        {menu && <TerminalCompletionMenu menu={menu} />}
      </div>
    </div>
  );
}
