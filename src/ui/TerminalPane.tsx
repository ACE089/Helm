import { useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { attachCompletionMenu, TerminalCompletionMenu, type CompletionMenu } from "./TerminalCompletionMenu";
import { codeFamily } from "../typography";
import { useApp } from "../app-store";
import { bridge, type TerminalSession } from "../bridge";
import { msg } from "../locale";

interface TerminalProps {
  mainId: string;
  tabId: string;
  cwd: string;
}

function terminalTheme() {
  const styles = getComputedStyle(document.documentElement);
  const background = styles.getPropertyValue("--canvas").trim();
  const foreground = styles.getPropertyValue("--ink").trim();
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: "#528bff55",
  };
}

// The workbench unmounts on collapse or chat switch. Keep both the screen and
// the PTY until the owning tab actually disappears from the store.
const screens = new Map<string, ReturnType<typeof createScreen>>();

function createScreen(host: HTMLElement, { mainId, tabId, cwd }: TerminalProps) {
  const term = new Terminal({
    theme: terminalTheme(),
    fontFamily: codeFamily("system"),
    fontSize: useApp.getState().settings.codeFontSize,
    lineHeight: 1.2,
    cursorBlink: true,
    minimumContrastRatio: 4.5,
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  fit.fit();
  const opening = bridge.openTerminal(cwd, term.cols, term.rows);
  const screen = { term, fit, opening };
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
    const { term, fit, opening } = screens.get(tabId) ?? createScreen(host, { mainId, tabId, cwd });
    const element = term.element!;
    if (element.parentElement !== host) host.appendChild(element);
    const refreshTheme = () => { term.options.theme = terminalTheme(); };
    refreshTheme();
    fit.fit();
    term.refresh(0, term.rows - 1);
    term.focus();
    const theme = new MutationObserver(refreshTheme);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const resize = new ResizeObserver(() => {
      if (host.clientWidth && host.clientHeight) fit.fit();
    });
    resize.observe(host);
    const detachMenu = attachCompletionMenu(term, opening, host, setMenu);
    return () => {
      detachMenu();
      resize.disconnect();
      theme.disconnect();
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
      term.options.fontFamily = fontFamily;
      term.options.fontSize = codeFontSize;
      fit.fit();
      term.refresh(0, term.rows - 1);
    };
    void document.fonts.load(`${codeFontSize}px ${family}`, "M0").then(
      () => apply(family),
      () => apply(codeFamily("system")),
    );
    return () => { cancelled = true; };
  }, [tabId, codeFont, codeFontSize]);

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-hidden p-3">
      <div className="relative h-full w-full">
        <div ref={hostRef} className="h-full w-full" role="region" aria-label={msg("终端")} />
        {menu && <TerminalCompletionMenu menu={menu} />}
      </div>
    </div>
  );
}
