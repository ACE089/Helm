import { describe, expect, it } from "vitest";
import { matchShortcut } from "./shortcuts";

function keyEvent(key: string, code: string, modifiers: Partial<Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">> = {}) {
  return { key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...modifiers };
}

describe("keyboard shortcuts", () => {
  it("matches macOS Command shortcuts, including the Option-modified character", () => {
    expect(matchShortcut(keyEvent("n", "KeyN", { metaKey: true }), true)?.id).toBe("new-chat");
    expect(matchShortcut(keyEvent("b", "KeyB", { metaKey: true }), true)?.id).toBe("sidebar");
    expect(matchShortcut(keyEvent("∫", "KeyB", { metaKey: true, altKey: true }), true)?.id).toBe("workbench");
    expect(matchShortcut(keyEvent(",", "Comma", { metaKey: true }), true)?.id).toBe("settings");
    expect(matchShortcut(keyEvent("k", "KeyK", { metaKey: true }), true)?.id).toBe("search");
  });

  it("uses Control on other platforms and ignores extra modifiers", () => {
    expect(matchShortcut(keyEvent("b", "KeyB", { ctrlKey: true, altKey: true }), false)?.id).toBe("workbench");
    expect(matchShortcut(keyEvent("k", "KeyK", { ctrlKey: true }), false)?.id).toBe("search");
    expect(matchShortcut(keyEvent("k", "KeyK", { metaKey: true }), false)).toBeUndefined();
    expect(matchShortcut(keyEvent("k", "KeyK", { ctrlKey: true, shiftKey: true }), false)).toBeUndefined();
    expect(matchShortcut(keyEvent("n", "KeyN", { metaKey: true, ctrlKey: true }), true)).toBeUndefined();
  });
});
