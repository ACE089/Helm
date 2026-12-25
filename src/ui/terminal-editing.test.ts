import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal, type IBufferRange } from "@xterm/xterm";
import type { TerminalSession, TerminalShellEditingState } from "../bridge/types";
import {
  attachTerminalEditing,
  buildDeleteSequence,
  isTerminalUndoShortcut,
  planSelectionEdit,
} from "./terminal-editing";
import { attachCompletionMenu } from "./TerminalCompletionMenu";

function write(term: Terminal, text: string): Promise<void> {
  return new Promise((done) => term.write(text, done));
}

function createHarness(opts: {
  cols?: number;
  rows?: number;
  shellEditingState?: () => Promise<TerminalShellEditingState>;
} = {}) {
  const term = new Terminal({ cols: opts.cols ?? 40, rows: opts.rows ?? 12 });
  const pasteTarget = new EventTarget();
  let selectionRange: IBufferRange | undefined;
  let selectionMode = 0;

  const clearSelection = vi.fn(() => {
    selectionRange = undefined;
  });
  const pasted: string[] = [];
  const emitted: string[] = [];
  term.onData((data) => emitted.push(data));

  Object.defineProperties(term, {
    hasSelection: { value: () => Boolean(selectionRange), configurable: true },
    getSelectionPosition: { value: () => selectionRange, configurable: true },
    clearSelection: { value: clearSelection, configurable: true },
    paste: {
      value: (text: string) => {
        pasted.push(text);
        const normalized = text.replace(/\r?\n/g, "\r");
        term.input(
          term.modes.bracketedPasteMode ? `\x1b[200~${normalized}\x1b[201~` : normalized,
        );
      },
      configurable: true,
    },
  });

  const setColumnMode = (active: boolean) => {
    selectionMode = active ? 3 : 0;
    const core = term as unknown as {
      _core?: { _selectionService?: { _activeSelectionMode?: number } };
    };
    if (core._core) {
      core._core._selectionService = { _activeSelectionMode: selectionMode };
    }
  };

  const setSelection = (startX: number, startY: number, endX: number, endY: number) => {
    selectionRange = { start: { x: startX, y: startY }, end: { x: endX, y: endY } };
    // Notify selection listeners via internal event if present; tests can also trigger directly.
  };

  let shellEditingState = opts.shellEditingState ?? (async () => ({ foreground: true, digitArgument: true }));
  const session = {
    shellEditingState: () => shellEditingState(),
    gitContext: async () => null,
    pathEntries: async () => [],
  } as unknown as TerminalSession;

  const keyHandlers: Array<(event: KeyboardEvent) => boolean> = [];
  const registerKeyHandler = (handler: (event: KeyboardEvent) => boolean) => {
    keyHandlers.unshift(handler);
    return () => {
      const idx = keyHandlers.indexOf(handler);
      if (idx >= 0) keyHandlers.splice(idx, 1);
    };
  };

  const dispatchKey = (init: Partial<KeyboardEvent> & { key: string; type?: string }) => {
    const prevented = { default: false, propagation: false };
    const event = {
      type: init.type ?? "keydown",
      key: init.key,
      metaKey: init.metaKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      altKey: init.altKey ?? false,
      shiftKey: init.shiftKey ?? false,
      repeat: init.repeat ?? false,
      isComposing: init.isComposing ?? false,
      keyCode: init.keyCode ?? 0,
      preventDefault: () => { prevented.default = true; },
      stopPropagation: () => { prevented.propagation = true; },
    } as unknown as KeyboardEvent;
    let allowXterm = true;
    for (const handler of keyHandlers) {
      if (handler(event) === false) {
        allowXterm = false;
        break;
      }
    }
    return { allowXterm, prevented };
  };

  const dispatchPaste = (text: string) => {
    const state = { defaultPrevented: false, propagationStopped: false, immediateStopped: false };
    const event = Object.assign(new Event("paste", { cancelable: true }), {
      clipboardData: { getData: (type: string) => (type === "text/plain" ? text : "") },
      preventDefault: () => { state.defaultPrevented = true; },
      stopPropagation: () => { state.propagationStopped = true; },
      stopImmediatePropagation: () => { state.immediateStopped = true; },
    });
    pasteTarget.dispatchEvent(event);
    return state;
  };

  const detach = attachTerminalEditing(term, Promise.resolve(session), registerKeyHandler, pasteTarget);

  return {
    term,
    write: (text: string) => write(term, text),
    pasteTarget,
    emitted,
    pasted,
    clearSelection,
    registerKeyHandler,
    setSelection,
    setColumnMode,
    setShellEditingState: (fn: () => Promise<TerminalShellEditingState>) => { shellEditingState = fn; },
    dispatchKey,
    dispatchPaste,
    cleanup: () => {
      detach();
      term.dispose();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("terminal-editing helpers", () => {
  it("matches only plain Cmd+Z keydown for terminal undo", () => {
    expect(isTerminalUndoShortcut({ type: "keydown", key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isTerminalUndoShortcut({ type: "keydown", key: "Z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isTerminalUndoShortcut({ type: "keyup", key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(isTerminalUndoShortcut({ type: "keydown", key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    expect(isTerminalUndoShortcut({ type: "keydown", key: "z", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(false);
    expect(isTerminalUndoShortcut({ type: "keydown", key: "z", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false })).toBe(false);
  });

  it("builds arrow + backspace sequences respecting application cursor keys mode and atomic digit-argument mode", () => {
    expect(buildDeleteSequence({ cursorDelta: 0, deleteCount: 3 }, false, false)).toBe("\x7f\x7f\x7f");
    expect(buildDeleteSequence({ cursorDelta: 0, deleteCount: 1 }, false, true)).toBe("\x7f");
    expect(buildDeleteSequence({ cursorDelta: 0, deleteCount: 3 }, false, true)).toBe("\x1b3\x7f");
    expect(buildDeleteSequence({ cursorDelta: -2, deleteCount: 12 }, false, true)).toBe("\x1b[D\x1b[D\x1b1\x1b2\x7f");
    expect(buildDeleteSequence({ cursorDelta: -2, deleteCount: 4 }, false, false)).toBe("\x1b[D\x1b[D\x7f\x7f\x7f\x7f");
    expect(buildDeleteSequence({ cursorDelta: 2, deleteCount: 1 }, false, true)).toBe("\x1b[C\x1b[C\x7f");
    expect(buildDeleteSequence({ cursorDelta: -2, deleteCount: 1 }, true, true)).toBe("\x1bOD\x1bOD\x7f");
    expect(buildDeleteSequence({ cursorDelta: 2, deleteCount: 5 }, true, true)).toBe("\x1bOC\x1bOC\x1b5\x7f");
  });
});

describe("Cmd+Z undo in terminal", () => {
  it("sends Ctrl+_ (\\x1f) and clears selection when shell is foreground on normal screen", async () => {
    const h = createHarness();
    try {
      await write(h.term, "% echo hello");
      h.setSelection(7, 0, 12, 0);
      const res = h.dispatchKey({ key: "z", metaKey: true });
      expect(res.allowXterm).toBe(false);
      expect(res.prevented.default).toBe(true);
      await vi.waitFor(() => expect(h.emitted).toContain("\x1f"));
      expect(h.clearSelection).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it("supports repeated Cmd+Z presses for multi-step undo", async () => {
    const h = createHarness();
    try {
      await write(h.term, "% echo hello");
      h.dispatchKey({ key: "z", metaKey: true });
      h.dispatchKey({ key: "z", metaKey: true, repeat: true });
      await vi.waitFor(() => expect(h.emitted.filter((d) => d === "\x1f")).toHaveLength(2));
    } finally {
      h.cleanup();
    }
  });

  it("does not send \\x1f when a foreground child process owns the tty or on alternate screen", async () => {
    const h = createHarness({
      shellEditingState: async () => ({ foreground: false, digitArgument: false }),
    });
    try {
      await write(h.term, "vim buffer");
      const r1 = h.dispatchKey({ key: "z", metaKey: true });
      expect(r1.allowXterm).toBe(false);
      expect(r1.prevented.default).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(h.emitted).toEqual([]);

      h.setShellEditingState(async () => ({ foreground: true, digitArgument: true }));
      await write(h.term, "\x1b[?1049hfullscreen TUI");
      expect(h.term.buffer.active.type).toBe("alternate");
      const r2 = h.dispatchKey({ key: "z", metaKey: true });
      expect(r2.allowXterm).toBe(false);
      await Promise.resolve();
      expect(h.emitted).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it("ignores Cmd+Z during IME composition or when stdin is disabled", async () => {
    const h = createHarness();
    try {
      await write(h.term, "% ");
      expect(h.dispatchKey({ key: "z", metaKey: true, isComposing: true }).allowXterm).toBe(true);
      h.term.options.disableStdin = true;
      expect(h.dispatchKey({ key: "z", metaKey: true }).allowXterm).toBe(true);
      await Promise.resolve();
      expect(h.emitted).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});

describe("Selection batch delete and Cmd+V replacement", () => {
  it("deletes selected range from end, middle, or right of cursor on Backspace and Delete", async () => {
    const h = createHarness();
    try {
      await h.write("% ");
      h.term.input("e");
      await h.write("echo hello world");
      h.emitted.length = 0;

      // Cursor at end (col 18). Select "hello" at [7, 12).
      h.setSelection(7, 0, 12, 0);
      const r1 = h.dispatchKey({ key: "Backspace" });
      expect(r1.allowXterm).toBe(false);
      await vi.waitFor(() =>
        expect(h.emitted).toEqual(["\x1b[D\x1b[D\x1b[D\x1b[D\x1b[D\x1b[D\x1b5\x7f"]),
      );
      expect(h.clearSelection).toHaveBeenCalledTimes(1);

      // Move cursor left to col 4 ("ec|ho hello world") and select "world" at [13, 18) with Delete key.
      h.emitted.length = 0;
      await h.write("\x1b[14D");
      h.setSelection(13, 0, 18, 0);
      const r2 = h.dispatchKey({ key: "Delete" });
      expect(r2.allowXterm).toBe(false);
      await vi.waitFor(() =>
        expect(h.emitted).toEqual(["\x1b[C".repeat(14) + "\x1b5\x7f"]),
      );

      // Shells without digit-argument (e.g. fish) fall back to repeated \x7f.
      h.setShellEditingState(async () => ({ foreground: true, digitArgument: false }));
      h.emitted.length = 0;
      h.setSelection(13, 0, 18, 0);
      h.dispatchKey({ key: "Backspace" });
      await vi.waitFor(() =>
        expect(h.emitted).toEqual(["\x1b[C".repeat(14) + "\x7f".repeat(5)]),
      );
    } finally {
      h.cleanup();
    }
  });

  it("replaces selected range on Cmd+V paste and preserves bracketed paste mode", async () => {
    const h = createHarness();
    try {
      await h.write("\x1b[?2004h% ");
      h.term.input("g");
      await h.write("git commit -m old");
      h.emitted.length = 0;

      // Select "old" at [16, 19) while cursor is at 19.
      h.setSelection(16, 0, 19, 0);
      const pasteRes = h.dispatchPaste("new msg");
      expect(pasteRes.defaultPrevented).toBe(true);
      expect(pasteRes.immediateStopped).toBe(true);
      await vi.waitFor(() => expect(h.emitted).toEqual([
        "\x1b3\x7f",
        "\x1b[200~new msg\x1b[201~",
      ]));
      expect(h.pasted).toEqual(["new msg"]);
    } finally {
      h.cleanup();
    }
  });

  it("counts wide CJK characters and emoji by character rather than screen column", async () => {
    const h = createHarness();
    try {
      await h.write("% ");
      h.term.input("e");
      // % (0..2), echo (2..7), 你(7..9, w=2), 好(9..11, w=2), 🚀(11..12, w=1 in xterm Unicode 6), end(12..15)
      await h.write("echo 你好🚀end");
      h.emitted.length = 0;

      // Select "你好🚀" -> columns [7, 12), cursor at 15 (3 chars after selection end: e, n, d).
      h.setSelection(7, 0, 12, 0);
      h.dispatchPaste("ok");
      await vi.waitFor(() => expect(h.emitted).toEqual([
        "\x1b[D\x1b[D\x1b[D\x1b3\x7f",
        "ok",
      ]));
    } finally {
      h.cleanup();
    }
  });

  it("handles soft-wrapped rows, wide-char wrap padding, and ZLE hard-wrapped full rows", async () => {
    // Soft wrap with wide char padding at right margin (cols = 10):
    // Row 0: "% echo ab" (cols 0..9, col 9 is empty wrap padding because 你 has width 2)
    // Row 1 (isWrapped): "你好cd" (cols 0..6)
    const h = createHarness({ cols: 10, rows: 6 });
    try {
      await h.write("% ");
      h.term.input("e");
      await h.write("echo ab你好cd");
      h.emitted.length = 0;

      // Select "b你好" from (row 0, col 8) to (row 1, col 4). Cursor is at (row 1, col 6) -> 2 chars after selection.
      h.setSelection(8, 0, 4, 1);
      h.dispatchKey({ key: "Backspace" });
      await vi.waitFor(() => expect(h.emitted).toEqual(["\x1b[D\x1b[D\x1b3\x7f"]));
    } finally {
      h.cleanup();
    }

    // ZLE hard wrap (explicit \r\n after filling row 0 completely):
    const h2 = createHarness({ cols: 10, rows: 6 });
    try {
      await h2.write("% ");
      h2.term.input("1");
      await h2.write("12345678\r\n90ab");
      h2.emitted.length = 0;
      // Select "7890" from (row 0, col 8) to (row 1, col 2); cursor at (row 1, col 4) -> 2 chars left, 4 deletes.
      h2.setSelection(8, 0, 2, 1);
      h2.dispatchKey({ key: "Backspace" });
      await vi.waitFor(() => expect(h2.emitted).toEqual(["\x1b[D\x1b[D\x1b4\x7f"]));
    } finally {
      h2.cleanup();
    }
  });

  it("clamps selection dragged into trailing blank space, but rejects RPROMPT overlap", async () => {
    const h = createHarness({ cols: 40, rows: 6 });
    try {
      await h.write("% \x1b[K\x1b[30C[RIGHT]\x1b[37D");
      h.term.input("e");
      await h.write("echo hi");
      h.emitted.length = 0;

      // Drag from "hi" (col 7) past command end (col 9) into trailing unwritten gap (col 20) -> clamps to [7, 9).
      h.setSelection(7, 0, 20, 0);
      h.dispatchKey({ key: "Backspace" });
      await vi.waitFor(() => expect(h.emitted).toEqual(["\x1b2\x7f"]));

      // Selecting RPROMPT itself or dragging into RPROMPT text (col 35) must not intercept.
      h.emitted.length = 0;
      h.setSelection(32, 0, 39, 0);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
      h.setSelection(7, 0, 35, 0);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("preserves prompt boundary across Ctrl+L redraw without capturing typed text as prompt", async () => {
    const h = createHarness({ cols: 40, rows: 6 });
    try {
      await h.write("➜  proj % ");
      h.term.input("e");
      await h.write("echo hello");
      // User presses Ctrl+L, shell clears screen and redraws prompt + command on row 0, then user types " world".
      h.term.input("\x0c");
      await h.write("\x1b[2J\x1b[H➜  proj % echo hello");
      h.term.input(" ");
      await h.write(" world");
      h.emitted.length = 0;

      // Selecting "hello" (cols 15..20) must still work (prompt is "➜  proj % " cols 0..10).
      h.setSelection(15, 0, 20, 0);
      h.dispatchKey({ key: "Backspace" });
      await vi.waitFor(() => expect(h.emitted).toEqual(["\x1b[D".repeat(6) + "\x1b5\x7f"]));

      // Selecting inside the prompt "proj" (cols 3..7) must still be rejected.
      h.setSelection(3, 0, 7, 0);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("leaves output-area, prompt, explicit-multiline, column, modifier, and empty-clipboard interactions untouched", async () => {
    const h = createHarness({ cols: 40, rows: 8 });
    try {
      await h.write("previous output line\r\n% ");
      h.term.input("e");
      await h.write("echo hello");
      h.emitted.length = 0;

      // 1. Previous output line selection -> normal behavior on Backspace and Paste.
      h.setSelection(0, 0, 8, 0);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
      expect(h.dispatchPaste("copied").defaultPrevented).toBe(false);

      // 2. Prompt prefix overlap -> normal behavior.
      h.setSelection(0, 1, 6, 1);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
      expect(h.dispatchPaste("x").defaultPrevented).toBe(false);

      // 3. Modifier + Backspace -> normal behavior even on valid editable selection.
      h.setSelection(7, 1, 12, 1);
      expect(h.dispatchKey({ key: "Backspace", altKey: true }).allowXterm).toBe(true);
      expect(h.dispatchKey({ key: "Backspace", metaKey: true }).allowXterm).toBe(true);

      // 4. Empty clipboard paste (e.g. image on clipboard) -> must not delete selection.
      expect(h.dispatchPaste("").defaultPrevented).toBe(false);

      // 5. Column selection -> normal behavior.
      h.setColumnMode(true);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
      h.setColumnMode(false);

      // 6. Explicit multi-line command -> cross-line selection rejected.
      h.term.input("\r");
      await h.write("\r\n% ");
      h.term.input("e");
      await h.write("echo a\r\necho b");
      h.setSelection(2, 2, 4, 3);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("falls back to single keystroke or normal paste when a child job owns the tty or state mutates mid-flight", async () => {
    let resolveState!: (value: TerminalShellEditingState) => void;
    const h = createHarness({
      shellEditingState: () => new Promise<TerminalShellEditingState>((resolve) => { resolveState = resolve; }),
    });
    try {
      await h.write("% ");
      h.term.input("e");
      await h.write("echo hello");
      h.emitted.length = 0;

      // Case A: Foreground is NOT the shell -> falls back to plain \x7f without clearing selection.
      h.setSelection(7, 0, 12, 0);
      expect(h.dispatchKey({ key: "Backspace" }).allowXterm).toBe(false);
      await Promise.resolve();
      resolveState({ foreground: false, digitArgument: false });
      await vi.waitFor(() => expect(h.emitted).toEqual(["\x7f"]));
      expect(h.clearSelection).not.toHaveBeenCalled();

      // Case B: Terminal output mutates while awaiting foreground check -> falls back to plain paste without delete.
      h.emitted.length = 0;
      h.pasted.length = 0;
      expect(h.dispatchPaste("replacement").defaultPrevented).toBe(true);
      await Promise.resolve();
      await h.write("!");
      resolveState({ foreground: true, digitArgument: true });
      await vi.waitFor(() => expect(h.pasted).toEqual(["replacement"]));
      expect(h.emitted).toEqual(["replacement"]);
      expect(h.clearSelection).not.toHaveBeenCalled();
    } finally {
      h.cleanup();
    }
  });

  it("ignores blank type-ahead lines and captures prompt after fresh single-line paste", async () => {
    const h = createHarness();
    try {
      // Simulate type-ahead on a blank line before prompt appears.
      h.term.input("a");
      expect(planSelectionEdit(h.term, null, null)).toBeNull();

      // Enter resets for fresh prompt; shell prints prompt; user pastes single-line command.
      h.term.input("\r");
      await h.write("\r\n~/repo % ");
      h.term.input("\x1b[200~echo world\x1b[201~");
      await h.write("echo world");
      h.emitted.length = 0;

      h.setSelection(14, 1, 19, 1);
      h.dispatchKey({ key: "Backspace" });
      await vi.waitFor(() => expect(h.emitted).toEqual(["\x1b5\x7f"]));
    } finally {
      h.cleanup();
    }
  });

  it("keeps editing shortcuts active after completion menu detaches", async () => {
    const h = createHarness();
    const host = Object.assign(new EventTarget(), {
      clientWidth: 320,
      clientHeight: 240,
      querySelector: () => ({ clientWidth: 312, clientHeight: 220 }),
    }) as unknown as HTMLElement;
    const session = {
      shellEditingState: async () => ({ foreground: true, digitArgument: true }),
      gitContext: async () => null,
      pathEntries: async () => [],
    } as unknown as TerminalSession;
    const detachMenu = attachCompletionMenu(h.term, Promise.resolve(session), host, () => {}, h.registerKeyHandler);
    try {
      detachMenu();
      await write(h.term, "% echo keep");
      const res = h.dispatchKey({ key: "z", metaKey: true });
      expect(res.allowXterm).toBe(false);
      await vi.waitFor(() => expect(h.emitted).toContain("\x1f"));
    } finally {
      h.cleanup();
    }
  });
});
