import { invoke } from "@tauri-apps/api/core";
import { bridge } from "../bridge";
import { useApp } from "../app-store";

export interface SelfTestPlan {
  cwd: string;
  prompt: string;
}

const TIMEOUT_MS = 30_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runSelfTest(plan: SelfTestPlan): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  const report: Record<string, unknown> = { ok: false };
  try {
    while (!useApp.getState().booted) {
      if (Date.now() > deadline) throw new Error("timeout waiting for boot");
      await wait(100);
    }
    const guard = useApp.getState().guard;
    report.guardReachable = guard?.reachable ?? false;
    report.guardCanLaunch = guard?.canLaunch ?? false;
    report.sessionsCount = (await bridge.listSessions()).length;

    useApp.getState().newChat(plan.cwd);
    const tabId = useApp.getState().activeTabId as string;
    useApp.getState().setDraft(plan.prompt);
    await useApp.getState().send();

    let answered = 0;
    for (;;) {
      const tab = useApp.getState().tabs[tabId];
      const pending = tab?.chat.pending[0];
      if (pending) {
        answered += 1;
        await useApp.getState().respond(pending.requestId, { behavior: "allow" }, false);
      }
      if (tab && tab.chat.status === "idle" && tab.chat.items.some((item) => item.kind === "turn_end")) break;
      if (Date.now() > deadline) throw new Error("timeout waiting for turn_end");
      await wait(100);
    }

    const tab = useApp.getState().tabs[tabId];
    const items = tab.chat.items;
    const turnEnds = items.filter((item) => item.kind === "turn_end");
    const lastTurnEnd = turnEnds[turnEnds.length - 1];
    report.initModels = tab.chat.init?.models?.length ?? 0;
    report.permissionsAnswered = answered;
    report.itemKinds = items.map((item) => item.kind);
    report.userTexts = items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
    report.assistantText = items
      .flatMap((item) => (item.kind === "assistant" ? item.blocks : []))
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("")
      .slice(0, 300);
    report.toolStatuses = items.flatMap((item) =>
      item.kind === "assistant"
        ? item.blocks.flatMap((block) =>
            block.kind === "tool" ? [{ name: block.name, status: block.status, result: block.result?.text ?? null }] : [],
          )
        : [],
    );
    report.turnEnd = lastTurnEnd && lastTurnEnd.kind === "turn_end"
      ? { isError: lastTurnEnd.isError, durationMs: lastTurnEnd.durationMs, text: lastTurnEnd.text ?? null }
      : null;
    report.authRequired = tab.chat.authRequired;
    report.authLoggedIn = useApp.getState().authLoggedIn;
    report.cliMode = tab.chat.cliMode;
    report.ok = true;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  }
  await invoke("selftest_report", { json: JSON.stringify(report) });
}
