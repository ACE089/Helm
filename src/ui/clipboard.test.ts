import { afterEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "./clipboard";

afterEach(() => vi.unstubAllGlobals());

function fallbackDocument() {
  const savedRange = {};
  const selectedRange = { cloneRange: vi.fn(() => savedRange) };
  const selection = {
    rangeCount: 1,
    getRangeAt: vi.fn(() => selectedRange),
    removeAllRanges: vi.fn(),
    addRange: vi.fn(),
  };
  const editor = {
    isConnected: true,
    focus: vi.fn(),
  };
  const textarea = {
    value: "",
    setAttribute: vi.fn(),
    style: {},
    select: vi.fn(),
    remove: vi.fn(),
  };
  const doc = {
    activeElement: editor,
    getSelection: () => selection,
    createElement: vi.fn(() => textarea),
    body: { appendChild: vi.fn() },
    execCommand: vi.fn(() => true),
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("unavailable")) } });
  return { doc, textarea, editor, selection, savedRange };
}

describe("writeClipboardText", () => {
  it("uses the Clipboard API without disturbing focus or selection", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await writeClipboardText("quoted text")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("quoted text");
  });

  it("falls back after Clipboard API rejection and restores the editor caret", async () => {
    const { doc, textarea, editor, selection, savedRange } = fallbackDocument();
    expect(await writeClipboardText("line one\nline two")).toBe(true);
    expect(textarea.value).toBe("line one\nline two");
    expect(doc.execCommand).toHaveBeenCalledWith("copy");
    expect(textarea.remove).toHaveBeenCalledTimes(1);
    expect(editor.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(selection.removeAllRanges).toHaveBeenCalledTimes(1);
    expect(selection.addRange).toHaveBeenCalledWith(savedRange);
  });

  it("restores text input selection and direction when the Clipboard API is missing", async () => {
    const { doc, editor } = fallbackDocument();
    const input = Object.assign(editor, {
      selectionStart: 2,
      selectionEnd: 7,
      selectionDirection: "backward",
      setSelectionRange: vi.fn(),
    });
    doc.activeElement = input;
    vi.stubGlobal("navigator", {});
    expect(await writeClipboardText("quoted text")).toBe(true);
    expect(input.setSelectionRange).toHaveBeenCalledWith(2, 7, "backward");
  });

  it("removes the temporary field and restores focus even when copying throws", async () => {
    const { doc, textarea, editor } = fallbackDocument();
    doc.execCommand.mockImplementation(() => { throw new Error("copy failed"); });
    expect(await writeClipboardText("quoted text")).toBe(false);
    expect(textarea.remove).toHaveBeenCalledTimes(1);
    expect(editor.focus).toHaveBeenCalledTimes(1);
  });
});
