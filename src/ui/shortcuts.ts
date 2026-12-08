export const SHORTCUTS = [
  { id: "new-chat", keys: "⌘N", description: "新建会话", key: "n", code: "KeyN", alt: false },
  { id: "sidebar", keys: "⌘B", description: "折叠或展开侧边栏", key: "b", code: "KeyB", alt: false },
  { id: "workbench", keys: "⌘⌥B", description: "打开或关闭右侧工作台", key: "b", code: "KeyB", alt: true },
  { id: "settings", keys: "⌘,", description: "打开设置", key: ",", code: "Comma", alt: false },
  { id: "search", keys: "⌘K", description: "聚焦会话搜索", key: "k", code: "KeyK", alt: false },
] as const;

export function shortcutLabel(id: typeof SHORTCUTS[number]["id"]): string {
  const keys = SHORTCUTS.find((shortcut) => shortcut.id === id)!.keys;
  return typeof navigator !== "undefined" && !/Mac|iPhone|iPad/.test(navigator.platform)
    ? keys.replace("⌘", "Ctrl+").replace("⌥", "Alt+")
    : keys;
}

export function matchShortcut(event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, mac: boolean) {
  if (!(mac ? event.metaKey : event.ctrlKey) || (mac ? event.ctrlKey : event.metaKey) || event.shiftKey) return undefined;
  return SHORTCUTS.find((entry) =>
    entry.alt === event.altKey &&
    (entry.key === event.key.toLowerCase() || (entry.alt && event.code === entry.code)));
}
