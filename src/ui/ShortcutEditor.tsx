import { msg } from "../locale";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import { isImeComposing } from "./ime";
import { IconUndo } from "./Icons";
import {
  SHORTCUTS,
  bindingFromEvent,
  checkBinding,
  defaultBinding,
  shortcutParts,
  type Binding,
  type ShortcutId,
  type ShortcutOverrides,
} from "./shortcuts";

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "CapsLock", "Fn"]);
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function sameBinding(a: Binding, b: Binding): boolean {
  return a.code === b.code && a.alt === b.alt && a.shift === b.shift;
}

function withBinding(overrides: ShortcutOverrides, id: ShortcutId, binding: Binding): ShortcutOverrides {
  const next = { ...overrides };
  if (sameBinding(binding, defaultBinding(id))) delete next[id];
  else next[id] = binding;
  return next;
}

export function ShortcutEditor() {
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const [error, setError] = useState<{ id: ShortcutId; text: string } | null>(null);
  const shortcutsRef = useRef(shortcuts);
  shortcutsRef.current = shortcuts;
  const buttonRefs = useRef<Partial<Record<ShortcutId, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        setRecording(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (isImeComposing(event) || event.repeat || MODIFIER_KEYS.has(event.key)) return;
      if (event.key === "Escape") {
        setRecording(null);
        setError(null);
        return;
      }
      const binding = bindingFromEvent(event, IS_MAC);
      if (!binding) {
        setError({ id: recording, text: msg("「{description}」需要 {value} 加字母、数字、标点或方向键", { description: SHORTCUTS.find((s) => s.id === recording)!.description, value: IS_MAC ? "⌘" : "Ctrl" }) });
        return;
      }
      const check = checkBinding(recording, binding, shortcutsRef.current);
      if (!check.ok) {
        setError({ id: recording, text: msg("无法设置「{description}」：{reason}", { description: SHORTCUTS.find((s) => s.id === recording)!.description, reason: check.reason }) });
        return;
      }
      useApp.getState().updateSettings({ shortcuts: withBinding(shortcutsRef.current, recording, binding) });
      setError(null);
      setRecording(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recording]);

  const resetOne = (id: ShortcutId) => {
    const binding = defaultBinding(id);
    const check = checkBinding(id, binding, shortcutsRef.current);
    if (!check.ok) {
      setError({ id, text: msg("无法恢复「{description}」的默认值：{reason}", { description: SHORTCUTS.find((s) => s.id === id)!.description, reason: check.reason }) });
      return;
    }
    setError(null);
    useApp.getState().updateSettings({ shortcuts: withBinding(shortcutsRef.current, id, binding) });
  };

  return (
    <>
      {SHORTCUTS.map((shortcut) => {
        const changed = shortcuts[shortcut.id] !== undefined;
        const isRecording = recording === shortcut.id;
        return (
          <div key={shortcut.id}>
            <div className="flex h-12 items-center justify-between gap-3">
              <span className="setting-label min-w-0 truncate text-ink">{shortcut.description}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {changed && (
                  <button
                    type="button"
                    onClick={() => resetOne(shortcut.id)}
                    title={msg("恢复默认")}
                    aria-label={msg("恢复「{description}」默认快捷键", { description: shortcut.description })}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconUndo size={13} />
                  </button>
                )}
                <button
                  type="button"
                  ref={(node) => {
                    buttonRefs.current[shortcut.id] = node;
                  }}
                  onClick={() => {
                    setError(null);
                    setRecording(shortcut.id);
                    buttonRefs.current[shortcut.id]?.focus();
                  }}
                  onBlur={() => setRecording((current) => (current === shortcut.id ? null : current))}
                  title={isRecording ? msg("按 Esc 取消") : msg("点击修改快捷键")}
                  aria-label={msg("{description}：{value}，点击修改快捷键", { description: shortcut.description, value: shortcutParts(shortcut.id, shortcuts).join(" ") })}
                  className="-mr-0.5 inline-flex items-center gap-1 rounded-md p-0.5 outline-none transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-line-strong"
                >
                  {isRecording ? (
                    <span className="inline-flex h-6 items-center rounded-md border border-blue bg-canvas px-2 text-[12px] text-blue">
                      {msg("请按组合键")}
                    </span>
                  ) : (
                    shortcutParts(shortcut.id, shortcuts).map((part, index) => (
                      <kbd
                        key={index}
                        className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-line bg-canvas px-1.5 font-sans text-[13px] font-medium leading-none text-ink"
                      >
                        {part}
                      </kbd>
                    ))
                  )}
                </button>
              </div>
            </div>
            {error?.id === shortcut.id && (
              <div role="alert" className="pb-2.5 text-right text-danger setting-note">
                {error.text}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
