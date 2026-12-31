import { cloneElement, type HTMLAttributes, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useExitContent } from "./use-exit-content";

type Panel = ReactElement<HTMLAttributes<HTMLElement> & { "data-menu-state"?: string }>;

export function MenuPresence({ children, portal = false }: {
  children: Panel | false | null | undefined;
  portal?: boolean;
}) {
  const { content, closing, onTransitionEnd } = useExitContent(children, "opacity");
  if (!content) return null;
  const panel = cloneElement(content, {
    "data-menu-state": closing ? "closing" : "open",
    ...(closing && { inert: true, onTransitionEnd }),
  });
  return portal && typeof document !== "undefined" ? createPortal(panel, document.body) : panel;
}
