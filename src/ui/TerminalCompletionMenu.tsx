import { useLayoutEffect, useRef } from "react";
import type { Terminal } from "@xterm/xterm";
import type { TerminalSession } from "../bridge/types";
import { IconFile, IconFolder, IconGitBranch, IconHistory, IconTerminal } from "./Icons";
import { isImeComposing } from "./ime";
import { completionInput, gitCompletions, type GitChoice } from "./terminal-git";
import { pathCompletions, pathQuery, type PathChoice } from "./terminal-path";
import { msg } from "../locale";

type Choice = GitChoice | PathChoice;

export interface CompletionMenu {
  items: Choice[];
  width: number;
  prefix: string;
  index: number;
  left: number;
  top: number;
  height: number;
  select: (index: number) => void;
  accept: (index: number, descend?: boolean) => void;
}

// Read the echoed command, including soft wraps. Never guess a replacement in
// the middle of a word, while viewing scrollback, or in a full-screen program.
function beforeCursor(term: Terminal) {
  const b = term.buffer.active;
  if (b.type !== "normal" || b.viewportY !== b.baseY || term.options.disableStdin) return null;
  let row = b.baseY + b.cursorY;
  let line = b.getLine(row);
  if (!line || line.translateToString(true, b.cursorX).trim()) return null;
  let text = line.translateToString(false, 0, b.cursorX);
  // ZLE sometimes moves the cursor to the next row explicitly, so xterm
  // does not mark that row as wrapped. Include a full preceding row too.
  while (row > 0 && text.length < 2048) {
    const previous = b.getLine(--row);
    if (!previous || (!line.isWrapped && !previous.getCell(term.cols - 1)?.getChars())) break;
    text = previous.translateToString(false) + text;
    line = previous;
  }
  return text;
}

function position(term: Terminal, host: HTMLElement, items: Choice[]) {
  const screen = host.querySelector<HTMLElement>(".xterm-screen")!;
  const cellHeight = screen.clientHeight / term.rows;
  const b = term.buffer.active;
  const y = Math.round(b.cursorY * cellHeight);
  const below = Math.ceil(y + cellHeight + 5);
  const available = host.clientHeight - below;
  const width = "insert" in items[0]
    ? Math.min(430, Math.max(254, 54 + 8 * Math.max(...items.map((item) => item.value.length))))
    : 430;
  const ideal = Math.min(items.length, 7) * 30 + 40;
  const above = available < ideal && y > available;
  const height = Math.min(ideal, above ? y - 5 : available);
  const x = b.cursorX * screen.clientWidth / term.cols;
  return {
    width, height,
    top: above ? y - 5 - height : below,
    left: Math.max(0, Math.min(x, host.clientWidth - width)),
  };
}

export function attachCompletionMenu(
  term: Terminal, opening: Promise<TerminalSession>, host: HTMLElement,
  render: (menu: CompletionMenu | null) => void,
  registerKeyHandler?: (handler: (event: KeyboardEvent) => boolean) => () => void,
) {
  let menu: CompletionMenu | null = null;
  let context: ReturnType<TerminalSession["gitContext"]> | undefined;
  let prompt: string | null = null;
  let armed = false;
  let generation = 0;
  const show = (next: CompletionMenu | null) => {
    if (next === menu) return;
    menu = next;
    render(menu);
  };
  const hide = () => {
    generation++;
    armed = false;
    show(null);
  };
  const readCommand = () => {
    const text = beforeCursor(term);
    if (text === null || document.activeElement !== term.textarea || term.hasSelection()) return null;
    const input = prompt !== null && text.startsWith(prompt)
      ? text.slice(prompt.length)
      : text.match(/(?:^|[%$#>❯➜] +)(\w+ +.*)$/u)?.[1];
    return input?.trimStart() ?? null;
  };

  async function update() {
    if (!armed) return;
    const line = readCommand();
    const version = ++generation;
    if (!line) {
      show(null);
      return;
    }
    const path = pathQuery(line);
    let result: { items: Choice[]; prefix: string } | null = null;
    if (path) {
      // Coalesce fast keystrokes before enumerating a potentially large directory.
      await new Promise((done) => setTimeout(done, 35));
      if (version !== generation) return;
      const entries = await opening.then((pty) =>
        pty.pathEntries(path.directory, path.prefix, path.directoriesOnly)
      ).catch(() => []);
      result = pathCompletions(path, entries);
    } else if (line.startsWith("git ")) {
      context ??= opening.then((pty) => pty.gitContext()).catch(() => null);
      const git = await context;
      result = git && gitCompletions(line, git);
    }
    if (version !== generation || readCommand() !== line) return;
    if (!result) {
      show(null);
      return;
    }
    const { items, prefix } = result;
    const select = (index: number) => {
      if (menu?.items === items && index !== menu.index) show({ ...menu, index });
    };
    const accept = (index: number, tab = false) => {
      if (menu?.items !== items || readCommand() !== line) return;
      const item = items[index];
      const descend = tab && item.kind === "folder";
      const value = "insert" in item ? (descend ? item.descend : item.insert) : item.value;
      hide();
      term.input(completionInput(path?.rawPrefix ?? prefix, value));
      armed = descend;
      term.focus();
    };
    show({ items, prefix, index: 0, select, accept, ...position(term, host, items) });
  }

  const data = term.onData((raw) => {
    const text = raw.replace(/^\x1b\[200~([\s\S]*)\x1b\[201~$/, "$1");
    hide();
    if (/[\r\n\x03\x15]/.test(text)) {
      prompt = null;
      context = undefined;
      return;
    }
    if (text === "\x7f" || !/[\x00-\x1f]/.test(text)) {
      prompt ??= beforeCursor(term);
      armed = true;
    }
  });
  const parsed = term.onWriteParsed(update);
  const resize = term.onResize(hide);
  const scroll = term.onScroll(() => {
    if (term.buffer.active.viewportY !== term.buffer.active.baseY) hide();
  });
  term.textarea?.addEventListener("blur", hide);
  term.textarea?.addEventListener("compositionstart", hide);
  host.addEventListener("mousedown", hide, true);
  // Holding Enter to accept must not turn a key repeat into execution.
  let insertedWithEnter = false;
  const onKeyEvent = (event: KeyboardEvent) => {
    if (event.key === "Enter" && event.type === "keyup") insertedWithEnter = false;
    if (insertedWithEnter && event.key === "Enter" && event.repeat) {
      event.preventDefault();
      return false;
    }
    if (!menu || event.type !== "keydown" || isImeComposing(event) ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return true;
    const { key } = event;
    if (!["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"].includes(key)) return true;
    event.preventDefault();
    event.stopPropagation();
    if (key === "Escape") hide();
    else if (key === "Tab" || key === "Enter") {
      insertedWithEnter = key === "Enter";
      menu.accept(menu.index, key === "Tab");
    } else {
      const delta = key === "ArrowUp" ? -1 : 1;
      menu.select((menu.index + delta + menu.items.length) % menu.items.length);
    }
    return false;
  };
  const detachKeyHandler = registerKeyHandler
    ? registerKeyHandler(onKeyEvent)
    : (() => {
        term.attachCustomKeyEventHandler(onKeyEvent);
        return () => term.attachCustomKeyEventHandler(() => true);
      })();

  return () => {
    hide();
    data.dispose();
    parsed.dispose();
    resize.dispose();
    scroll.dispose();
    term.textarea?.removeEventListener("blur", hide);
    term.textarea?.removeEventListener("compositionstart", hide);
    host.removeEventListener("mousedown", hide, true);
    detachKeyHandler();
  };
}

export function TerminalCompletionMenu({ menu }: { menu: CompletionMenu }) {
  const list = useRef<HTMLDivElement>(null);
  const paths = "insert" in menu.items[0];
  useLayoutEffect(() => {
    list.current?.children[menu.index]?.scrollIntoView({ block: "nearest" });
  }, [menu.index, menu.items]);
  return (
    <div
      className="popover-panel absolute z-30 flex max-w-full flex-col overflow-hidden"
      style={{ width: menu.width, left: menu.left, top: menu.top, height: menu.height, animation: "none" }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div ref={list} role="listbox" aria-label={paths ? msg("路径补全") : msg("Git 补全")} className="min-h-0 flex-1 overflow-y-auto p-1">
        {menu.items.map(({ value, detail, kind }, index) => {
          const Icon = kind === "folder" ? IconFolder : kind === "file" ? IconFile
            : kind === "branch" || kind === "remote" ? IconGitBranch
            : kind === "revision" ? IconHistory : IconTerminal;
          return (
            <button
              key={kind + value}
              type="button"
              role="option"
              aria-selected={index === menu.index}
              tabIndex={-1}
              title={detail ? value + " · " + detail : value}
              onMouseMove={() => menu.select(index)}
              onClick={() => menu.accept(index)}
              className="flex h-[30px] w-full items-center gap-2 rounded-[7px] px-2 text-left aria-selected:bg-active"
            >
              <Icon size={14} className="shrink-0 text-muted" />
              <span className="max-w-full truncate font-mono text-[13px]">
                <span className="text-blue">{value.slice(0, menu.prefix.length)}</span>
                {value.slice(menu.prefix.length)}
              </span>
              {detail && <span className="ml-auto min-w-0 max-w-[66%] truncate text-[11.5px] text-muted">{detail}</span>}
            </button>
          );
        })}
      </div>
      <div className="flex h-[30px] shrink-0 items-center gap-3 border-t border-line bg-surface px-3 text-[11px] text-muted">
        {paths ? (
          <>
            <span><kbd className="rounded border border-line-strong px-1">Enter</kbd> {msg("插入")}</span>
            <span><kbd className="rounded border border-line-strong px-1">Tab</kbd> {menu.items[menu.index].kind === "folder" ? msg("下一级") : msg("插入")}</span>
            <span className="ml-auto">{msg("Esc 关闭")}</span>
          </>
        ) : (
          <><span>{msg("↑ ↓ 选择")}</span><span>{msg("Enter / Tab 插入")}</span><span>{msg("Esc 关闭")}</span></>
        )}
      </div>
    </div>
  );
}
