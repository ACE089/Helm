import { createTauriBridge } from "./tauri";
import type { Bridge } from "./types";

export let bridge: Bridge;

export async function initBridge(): Promise<void> {
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    const scenario = new URLSearchParams(window.location.search).get("scenario") ?? "default";
    const { createMockBridge } = await import("./mock");
    bridge = createMockBridge(scenario);
    return;
  }
  bridge = createTauriBridge();
}

export * from "./types";
