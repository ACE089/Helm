import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Render cloud modals at document.body so `.helm-sheet` stacking isolation
 * (WebKit continuous-corner fallback) never traps modal backdrops beneath
 * sidebar controls such as `.sidebar-nav`.
 */
export function CloudModalPortal({ children }: { children: ReactNode }) {
  return typeof document !== "undefined" ? createPortal(children, document.body) : children;
}
