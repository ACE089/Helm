import { create } from "zustand";
import { bridge } from "./bridge";

type Phase = "idle" | "available" | "installing" | "failed" | "installed";

interface AppUpdateState {
  phase: Phase;
  version: string;
  percent: number;
  dismissed: string;
  checking: boolean;
  check(): Promise<void>;
  install(): Promise<void>;
  dismiss(): void;
}

export const useAppUpdate = create<AppUpdateState>((set, get) => ({
  phase: "idle",
  version: "",
  percent: 0,
  dismissed: "",
  checking: false,
  async check() {
    const { phase, checking } = get();
    if (checking || phase === "installing" || phase === "installed") return;
    set({ checking: true });
    try {
      const result = await bridge.checkAppUpdate();
      if (!result || result.version === get().dismissed) {
        set({ phase: "idle", version: "" });
      } else if (result.installed || result.version !== get().version) {
        set({ phase: result.installed ? "installed" : "available", version: result.version });
      }
    } catch {
      // Remain quiet offline and keep any previous offer available for retry.
    } finally {
      set({ checking: false });
    }
  },
  async install() {
    const { phase, version, checking } = get();
    if (checking || (phase !== "available" && phase !== "failed")) return;
    set({ phase: "installing", percent: 0 });
    try {
      await bridge.installAppUpdate(version, percent => {
        if (get().phase === "installing") set({ percent });
      });
      set({ phase: "installed" });
    } catch {
      set({ phase: "failed" });
    }
  },
  dismiss() {
    if (get().phase !== "installing") set({ dismissed: get().version, phase: "idle", version: "" });
  },
}));
