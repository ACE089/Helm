import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { msg } from "../locale";
import { writeClipboardText } from "./clipboard";
import { isImeComposing } from "./ime";
import { clampPopoverPosition } from "./quote-menu-position";

// Native editing, terminal paste and media controls remain available.
export function needsNativeContextMenu(target: { closest?: (selector: string) => unknown } | null): boolean {
  return Boolean(target?.closest?.('input, textarea, [contenteditable="true"], .xterm, video, audio'));
}

export function AppContextMenu() {
  const [menu, setMenu] = useState<{ left: number; top: number; text: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      // A surface with its own menu owns this event, including portaled menus.
      if (event.defaultPrevented || needsNativeContextMenu(event.target as HTMLElement | null)) return;
      event.preventDefault();
      const text = window.getSelection()?.toString() ?? "";
      setMenu(text ? { text, ...clampPopoverPosition({ x: event.clientX, y: event.clientY,
        width: 160, height: 40, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }) } : null);
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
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
  return createPortal(<div ref={menuRef} role="menu" data-app-context-menu aria-label={msg("代码操作菜单")}
    style={{ left: menu.left, top: menu.top }} className="popover-panel fixed z-[110] w-40 p-1"
    onContextMenu={event => event.preventDefault()}>
    <button type="button" role="menuitem" className="w-full rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
      onClick={() => { setMenu(null); void writeClipboardText(menu.text); }}>{msg("复制")}</button>
  </div>, document.body);
}
