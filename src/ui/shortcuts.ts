import { msg } from "../locale";

export const SHORTCUTS = [
  { id: "new-chat", keys: "⌘N", get description() { return msg("新建会话"); }, key: "n", code: "KeyN", alt: false },
  { id: "sidebar", keys: "⌘B", get description() { return msg("折叠或展开侧边栏"); }, key: "b", code: "KeyB", alt: false },
  { id: "workbench", keys: "⌘⌥B", get description() { return msg("打开或关闭右侧工作台"); }, key: "b", code: "KeyB", alt: true },
  { id: "settings", keys: "⌘,", get description() { return msg("打开设置"); }, key: ",", code: "Comma", alt: false },
  { id: "search", keys: "⌘K", get description() { return msg("聚焦会话搜索"); }, key: "k", code: "KeyK", alt: false },
  { id: "quick-open", keys: "⌘O", get description() { return msg("快速打开文件"); }, key: "o", code: "KeyO", alt: false },
  { id: "file-find", keys: "⌘F", get description() { return msg("在当前区域查找"); }, key: "f", code: "KeyF", alt: false },
  { id: "workspace-search", keys: "⌘⇧F", get description() { return msg("搜索工作区代码"); }, key: "f", code: "KeyF", alt: false, shift: true },
  { id: "nav-back", keys: "⌘[", get description() { return msg("文件后退"); }, key: "[", code: "BracketLeft", alt: false },
  { id: "nav-forward", keys: "⌘]", get description() { return msg("文件前进"); }, key: "]", code: "BracketRight", alt: false },
] as const;

export type ShortcutId = typeof SHORTCUTS[number]["id"];
export type Binding = { code: string; alt: boolean; shift: boolean };
export type ShortcutOverrides = Partial<Record<ShortcutId, Binding>>;

type KeyEventLike = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

const PUNCTUATION_GLYPHS: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

const RESERVED_PRIMARY_ONLY = new Set(["KeyA", "KeyC", "KeyV", "KeyX", "KeyZ", "KeyY", "KeyQ", "KeyW", "KeyM", "KeyH"]);

function isMacPlatform(): boolean {
  return typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);
}

function isSupportedCode(code: unknown): code is string {
  return typeof code === "string" && (/^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code) || Object.hasOwn(PUNCTUATION_GLYPHS, code));
}

function chordKey(binding: Binding): string {
  return `${binding.code}|${binding.alt ? 1 : 0}|${binding.shift ? 1 : 0}`;
}

export function defaultBinding(id: ShortcutId): Binding {
  const entry = SHORTCUTS.find((shortcut) => shortcut.id === id)!;
  return { code: entry.code, alt: entry.alt, shift: "shift" in entry ? entry.shift : false };
}

export function effectiveBinding(id: ShortcutId, overrides: ShortcutOverrides = {}): Binding {
  return overrides[id] ?? defaultBinding(id);
}

export function bindingFromEvent(event: KeyEventLike, mac: boolean): Binding | null {
  if (!(mac ? event.metaKey : event.ctrlKey) || (mac ? event.ctrlKey : event.metaKey)) return null;
  const code = !event.altKey && /^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : event.code;
  if (!isSupportedCode(code)) return null;
  return { code, alt: event.altKey, shift: event.shiftKey };
}

export type BindingCheck = { ok: true } | { ok: false; reason: string };

function reservedReason(binding: Binding): string | undefined {
  if (!isSupportedCode(binding.code)) return msg("不支持该按键，请使用字母、数字、标点或方向键");
  if (!binding.alt && !binding.shift && RESERVED_PRIMARY_ONLY.has(binding.code)) {
    return msg("该组合键为系统保留，请加上 Option 或 Shift");
  }
  if (binding.shift && !binding.alt && binding.code === "KeyZ") return msg("该组合键为系统保留，请换一个");
  return undefined;
}

export function checkBinding(id: ShortcutId, binding: Binding, overrides: ShortcutOverrides = {}): BindingCheck {
  const reason = reservedReason(binding);
  if (reason) return { ok: false, reason };
  const key = chordKey(binding);
  const other = SHORTCUTS.find((entry) => entry.id !== id && chordKey(effectiveBinding(entry.id, overrides)) === key);
  if (other) return { ok: false, reason: msg("已被「{action}」使用", { action: other.description }) };
  return { ok: true };
}

export function matchShortcut(
  event: KeyEventLike,
  mac: boolean,
  overrides: ShortcutOverrides = {},
) {
  const pressed = bindingFromEvent(event, mac);
  if (!pressed) return undefined;
  const key = chordKey(pressed);
  return SHORTCUTS.find((entry) => chordKey(effectiveBinding(entry.id, overrides)) === key);
}

export function shortcutParts(id: ShortcutId, overrides: ShortcutOverrides = {}, mac = isMacPlatform()): string[] {
  const binding = effectiveBinding(id, overrides);
  const glyph = binding.code.startsWith("Key")
    ? binding.code.slice(3)
    : binding.code.startsWith("Digit")
      ? binding.code.slice(5)
      : PUNCTUATION_GLYPHS[binding.code] ?? binding.code;
  const parts = [mac ? "⌘" : "Ctrl"];
  if (binding.alt) parts.push(mac ? "⌥" : "Alt");
  if (binding.shift) parts.push(mac ? "⇧" : "Shift");
  parts.push(glyph);
  return parts;
}

export function shortcutLabel(id: ShortcutId, overrides: ShortcutOverrides = {}): string {
  const mac = isMacPlatform();
  return shortcutParts(id, overrides, mac).join(mac ? "" : "+");
}

export function readShortcuts(raw: unknown): ShortcutOverrides {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const accepted: ShortcutOverrides = {};
  const seen = new Set<string>();
  for (const entry of SHORTCUTS) {
    const value = source[entry.id];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const { code, alt, shift } = value as Record<string, unknown>;
    if (typeof alt !== "boolean" || typeof shift !== "boolean" || !isSupportedCode(code)) continue;
    const binding: Binding = { code, alt, shift };
    const key = chordKey(binding);
    if (key === chordKey(defaultBinding(entry.id)) || reservedReason(binding) || seen.has(key)) continue;
    seen.add(key);
    accepted[entry.id] = binding;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of SHORTCUTS) {
      const binding = accepted[entry.id];
      if (!binding) continue;
      if (SHORTCUTS.some((other) => other.id !== entry.id && chordKey(effectiveBinding(other.id, accepted)) === chordKey(binding))) {
        delete accepted[entry.id];
        changed = true;
      }
    }
  }
  return accepted;
}
