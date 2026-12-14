import { installTaskNotifications } from "./task-notifications";
import { invoke } from "@tauri-apps/api/core";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { initBridge } from "./bridge";
import type { SelfTestPlan } from "./selftest/run-selftest";

async function runSelfTestIfRequested(): Promise<void> {
  let plan: SelfTestPlan | null = null;
  try {
    plan = await invoke<SelfTestPlan | null>("selftest_plan");
  } catch {
    return;
  }
  if (plan) {
    const { runSelfTest } = await import("./selftest/run-selftest");
    await runSelfTest(plan);
  }
}

void initBridge().then(() => {
  installTaskNotifications();
  createRoot(document.getElementById("root")!).render(<App />);
  void runSelfTestIfRequested();
});
