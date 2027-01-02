import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useApp } from "../app-store";
import { msg } from "../locale";
import { copyImageItemToClipboard, type MediaPreviewItem } from "./MediaPreview";
import { writeClipboardText } from "./clipboard";
import { isImeComposing } from "./ime";
import { clampPopoverPosition } from "./quote-menu-position";

// Native editing, terminal paste and media controls remain available.
export function needsNativeContextMenu(target: { closest?: (selector: string) => unknown } | null): boolean {
  return Boolean(target?.closest?.('input, textarea, [contenteditable="true"], .xterm, video, audio'));
}

export function markdownFilePathAt(target: Element | null): string | undefined {
  return target?.closest("[data-markdown-file-path]")?.getAttribute("data-markdown-file-path") ?? undefined;
}

export async function copyFilePath(path: string) {
  const ok = await writeClipboardText(path);
  useApp.getState().showToast(ok ? msg("已复制路径") : msg("复制路径失败"), ok ? "info" : "warn");
}

// Use the original attachment bytes, even when the thumbnail is cropped or scaled.
export function inlineClipboardImage(src: string): MediaPreviewItem | null {
  const header = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(src);
  if (!header || src.length === header[0].length) return null;
  return {
    id: "clipboard", kind: "image", label: msg("复制图片"),
    mediaType: header[1].toLowerCase(), data: src.slice(header[0].length),
  };
}

type MenuAction = { label: string; run: () => void };
type Menu = { left: number; top: number } & ({ image: MediaPreviewItem } | { text: string } | { actions: MenuAction[] });
const actionsEvent = "helm-context-actions";

export function openContextActions(x: number, y: number, actions: MenuAction[]) {
  if (!actions.length) return;
  const position = clampPopoverPosition({ x, y, width: 196, height: actions.length * 32 + 8,
    viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
  document.dispatchEvent(new CustomEvent(actionsEvent, { detail: { actions, ...position } }));
}

export function AppContextMenu() {
  const [menu, setMenu] = useState<Menu | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      // A surface with its own menu owns this event, including portaled menus.
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || needsNativeContextMenu(target)) return;
      const img = target?.closest("img");
      const image = img && inlineClipboardImage(img.src);
      if (img && !image) return;
      event.preventDefault();
      const filePath = markdownFilePathAt(target);
      const text = window.getSelection()?.toString();
      const position = clampPopoverPosition({ x: event.clientX, y: event.clientY,
        width: filePath ? 196 : 160, height: filePath && text?.trim() ? 72 : 40,
        viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
      if (image) return setMenu({ image, ...position });
      if (filePath) {
        const actions: MenuAction[] = [];
        if (text?.trim()) actions.push({ label: msg("复制"), run: () => void writeClipboardText(text) });
        actions.push({ label: msg("复制文件路径"), run: () => void copyFilePath(filePath) });
        return setMenu({ actions, ...position });
      }
      setMenu(text ? { text, ...position } : null);
    };
    const onActions = (event: Event) => setMenu((event as CustomEvent<Menu>).detail);
    document.addEventListener(actionsEvent, onActions);
    document.addEventListener("contextmenu", onContextMenu);
    return () => {
      document.removeEventListener(actionsEvent, onActions);
      document.removeEventListener("contextmenu", onContextMenu);
    };
  }, []);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    const close = () => setMenu(null);
    const onDown = (event: MouseEvent) => { if (!menuRef.current?.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault(); event.stopPropagation(); close();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);
  if (!menu) return null;
  const label = "image" in menu ? msg("复制图片") : msg("复制");
  const copy = async () => {
    setMenu(null);
    if ("text" in menu) return writeClipboardText(menu.text);
    if (!("image" in menu)) return;
    const ok = await copyImageItemToClipboard(menu.image, null).catch(() => false);
    useApp.getState().showToast(ok ? msg("已复制图片") : msg("复制图片失败"), ok ? "info" : "error");
  };
  const actions = "actions" in menu ? menu.actions : [{ label, run: copy }];
  return createPortal(<div ref={menuRef} role="menu" data-app-context-menu aria-label={actions[0].label}
    style={{ left: menu.left, top: menu.top }} className="popover-panel fixed z-[110] min-w-44 w-max max-w-64 p-1"
    onContextMenu={event => event.preventDefault()}>
    {actions.map(action => (
      <button key={action.label} type="button" role="menuitem"
        className="w-full whitespace-nowrap rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover focus-visible:bg-hover"
        onClick={() => { setMenu(null); action.run(); }}>{action.label}</button>
    ))}
  </div>, document.body);
}
