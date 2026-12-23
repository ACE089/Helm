import { describe, expect, it } from "vitest";
import { bindingFromEvent, checkBinding, matchShortcut, readShortcuts, shortcutLabel, shortcutParts } from "./shortcuts";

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

  it("matches quick open and in-file find only with the bare platform modifier", () => {
    expect(matchShortcut(keyEvent("o", "KeyO", { metaKey: true }), true)?.id).toBe("quick-open");
    expect(matchShortcut(keyEvent("f", "KeyF", { metaKey: true }), true)?.id).toBe("file-find");
    expect(matchShortcut(keyEvent("f", "KeyF", { ctrlKey: true }), false)?.id).toBe("file-find");
    expect(matchShortcut(keyEvent("f", "KeyF", { metaKey: true, shiftKey: true }), true)?.id).toBe("workspace-search");
    expect(matchShortcut(keyEvent("o", "KeyO", { metaKey: true, altKey: true }), true)).toBeUndefined();
    expect(matchShortcut(keyEvent("f", "KeyF", {}), true)).toBeUndefined();
  });

  it("uses Control on other platforms and ignores extra modifiers", () => {
    expect(matchShortcut(keyEvent("b", "KeyB", { ctrlKey: true, altKey: true }), false)?.id).toBe("workbench");
    expect(matchShortcut(keyEvent("k", "KeyK", { ctrlKey: true }), false)?.id).toBe("search");
    expect(matchShortcut(keyEvent("k", "KeyK", { metaKey: true }), false)).toBeUndefined();
    expect(matchShortcut(keyEvent("k", "KeyK", { ctrlKey: true, shiftKey: true }), false)).toBeUndefined();
    expect(matchShortcut(keyEvent("n", "KeyN", { metaKey: true, ctrlKey: true }), true)).toBeUndefined();
  });

  it("dispatches custom Option/Shift chords and deactivates the replaced default", () => {
    const overrides = { "quick-open": { code: "KeyO", alt: false, shift: true } };
    expect(matchShortcut(keyEvent("O", "KeyO", { metaKey: true, shiftKey: true }), true, overrides)?.id).toBe("quick-open");
    expect(matchShortcut(keyEvent("o", "KeyO", { metaKey: true }), true, overrides)).toBeUndefined();
    const optionOverride = { search: { code: "KeyJ", alt: true, shift: true } };
    expect(matchShortcut(keyEvent("Ô", "KeyJ", { metaKey: true, altKey: true, shiftKey: true }), true, optionOverride)?.id).toBe("search");
    expect(matchShortcut(keyEvent("k", "KeyK", { metaKey: true }), true, optionOverride)).toBeUndefined();
  });

  it("renders distinct key parts and labels for custom bindings", () => {
    const overrides = { "quick-open": { code: "KeyO", alt: true, shift: true } };
    expect(shortcutParts("quick-open", overrides, true)).toEqual(["⌘", "⌥", "⇧", "O"]);
    expect(shortcutParts("quick-open", overrides, false)).toEqual(["Ctrl", "Alt", "Shift", "O"]);
    expect(shortcutParts("settings", {}, true)).toEqual(["⌘", ","]);
    expect(shortcutLabel("workbench")).toMatch(/B$/);
  });

  it("validates recorded chords", () => {
    expect(bindingFromEvent(keyEvent("o", "KeyO", { metaKey: true, shiftKey: true }), true)).toEqual({ code: "KeyO", alt: false, shift: true });
    expect(bindingFromEvent(keyEvent("o", "KeyO"), true)).toBeNull();
    expect(bindingFromEvent(keyEvent("F5", "F5", { metaKey: true }), true)).toBeNull();
    expect(checkBinding("search", { code: "KeyC", alt: false, shift: false }).ok).toBe(false);
    expect(checkBinding("search", { code: "KeyZ", alt: false, shift: true }).ok).toBe(false);
    expect(checkBinding("search", { code: "KeyZ", alt: true, shift: false }).ok).toBe(true);
    const conflict = checkBinding("search", { code: "KeyN", alt: false, shift: false });
    expect(conflict.ok).toBe(false);
    expect(!conflict.ok && conflict.reason).toContain("新建会话");
    expect(checkBinding("search", { code: "KeyK", alt: false, shift: false }).ok).toBe(true);
    expect(checkBinding("new-chat", { code: "KeyK", alt: false, shift: false }, { search: { code: "KeyJ", alt: false, shift: false } }).ok).toBe(true);
  });

  it("reads stored overrides defensively", () => {
    expect(readShortcuts(undefined)).toEqual({});
    expect(readShortcuts([])).toEqual({});
    expect(readShortcuts({ search: { code: "Escape", alt: false, shift: false }, sidebar: "x", settings: { code: "KeyJ" }, bogus: {} })).toEqual({});
    expect(readShortcuts({ search: { code: "KeyK", alt: false, shift: false } })).toEqual({});
    expect(readShortcuts({ "quick-open": { code: "KeyO", alt: false, shift: true } })).toEqual({ "quick-open": { code: "KeyO", alt: false, shift: true } });
    expect(readShortcuts({ search: { code: "KeyN", alt: false, shift: false } })).toEqual({});
    expect(readShortcuts({ search: { code: "KeyC", alt: false, shift: false } })).toEqual({});
    const duplicated = readShortcuts({
      search: { code: "KeyJ", alt: false, shift: false },
      settings: { code: "KeyJ", alt: false, shift: false },
    });
    expect(Object.keys(duplicated)).toHaveLength(1);
  });

  it("retains stored swaps and reassignment chains", () => {
    const swap = {
      "new-chat": { code: "KeyB", alt: false, shift: false },
      sidebar: { code: "KeyN", alt: false, shift: false },
    };
    expect(readShortcuts(swap)).toEqual(swap);
    const chain = {
      "new-chat": { code: "KeyK", alt: false, shift: false },
      search: { code: "KeyJ", alt: false, shift: false },
    };
    expect(readShortcuts(chain)).toEqual(chain);
  });

  it("matches ASCII letters by logical key so non-QWERTY layouts keep their defaults", () => {
    expect(matchShortcut(keyEvent("n", "KeyM", { metaKey: true }), true)?.id).toBe("new-chat");
    expect(matchShortcut(keyEvent("∫", "KeyB", { metaKey: true, altKey: true }), true)?.id).toBe("workbench");
  });

  it("matches file navigation back and forward shortcuts on macOS and non-Mac", () => {
    expect(matchShortcut(keyEvent("[", "BracketLeft", { metaKey: true }), true)?.id).toBe("nav-back");
    expect(matchShortcut(keyEvent("]", "BracketRight", { metaKey: true }), true)?.id).toBe("nav-forward");
    expect(matchShortcut(keyEvent("[", "BracketLeft", { ctrlKey: true }), false)?.id).toBe("nav-back");
    expect(matchShortcut(keyEvent("]", "BracketRight", { ctrlKey: true }), false)?.id).toBe("nav-forward");
    expect(matchShortcut(keyEvent("[", "BracketLeft", { metaKey: true, shiftKey: true }), true)).toBeUndefined();
    expect(shortcutParts("nav-back", {}, true)).toEqual(["⌘", "["]);
    expect(shortcutParts("nav-forward", {}, false)).toEqual(["Ctrl", "]"]);
    expect(checkBinding("nav-back", { code: "BracketLeft", alt: false, shift: false }).ok).toBe(true);
    expect(checkBinding("nav-forward", { code: "BracketRight", alt: false, shift: false }).ok).toBe(true);
  });

  it("supports workspace-search default Shift chord without conflicting with file-find", () => {
    expect(matchShortcut(keyEvent("F", "KeyF", { metaKey: true, shiftKey: true }), true)?.id).toBe("workspace-search");
    expect(matchShortcut(keyEvent("F", "KeyF", { ctrlKey: true, shiftKey: true }), false)?.id).toBe("workspace-search");
    expect(matchShortcut(keyEvent("f", "KeyF", { metaKey: true }), true)?.id).toBe("file-find");
    expect(matchShortcut(keyEvent("f", "KeyF", { metaKey: true, altKey: true, shiftKey: true }), true)).toBeUndefined();
    expect(shortcutParts("workspace-search", {}, true)).toEqual(["⌘", "⇧", "F"]);
    expect(shortcutParts("workspace-search", {}, false)).toEqual(["Ctrl", "Shift", "F"]);
    expect(readShortcuts({ "workspace-search": { code: "KeyF", alt: false, shift: true } })).toEqual({});
    const conflict = checkBinding("workspace-search", { code: "KeyF", alt: false, shift: false });
    expect(conflict.ok).toBe(false);
    expect(checkBinding("workspace-search", { code: "KeyF", alt: false, shift: true }).ok).toBe(true);
    expect(shortcutLabel("workspace-search")).toMatch(/F$/);
  });
});
