import { invoke } from "@tauri-apps/api/core";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import type { Item } from "../chat/types";
import type { HarnessId } from "../harness";

export interface SelfTestPlan {
  cwd: string;
  prompt: string;
  harness: string;
  timeoutMs: number;
  reopen: boolean;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function beforeDeadline<T>(run: () => Promise<T>, deadline: number, message: string): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(message);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), remaining); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function itemReport(items: Item[]) {
  return {
    itemKinds: items.map((item) => item.kind),
    userTexts: items.flatMap((item) => item.kind === "user" ? [item.text] : []),
    assistantText: items
      .flatMap((item) => item.kind === "assistant" ? item.blocks : [])
      .flatMap((block) => block.kind === "text" ? [block.text] : []).join("").slice(0, 300),
    toolStatuses: items.flatMap((item) => item.kind === "assistant"
      ? item.blocks.flatMap((block) => block.kind === "tool" ? [{ name: block.name, status: block.status, result: block.result?.text ?? null }] : [])
      : []),
  };
}

export async function runSelfTest(plan: SelfTestPlan): Promise<void> {
  const deadline = Date.now() + plan.timeoutMs;
  const report: Record<string, unknown> = {
    ok: false, harness: plan.harness, sessionId: null, acpConfigOptions: [], acpCommands: 0,
    contextUsage: null, tabTitle: null, turnEnd: null, notices: [],
  };
  let tabId: string | null = null;
  try {
    while (!useApp.getState().booted) {
      if (Date.now() > deadline) throw new Error("timeout waiting for boot");
      await wait(100);
    }
    const guard = useApp.getState().guard;
    report.guardReachable = guard?.reachable ?? false;
    report.guardCanLaunch = guard?.canLaunch ?? false;
    report.sessionsCount = (await beforeDeadline(() => bridge.listSessions(), deadline, "timeout waiting for sessions")).length;

    if (plan.harness !== "claude" && plan.harness !== "antigravity") throw new Error(`unknown harness: ${plan.harness}`);
    const previousDefault = useApp.getState().settings.defaultHarness;
    try {
      useApp.getState().updateSettings({ defaultHarness: plan.harness as HarnessId });
      useApp.getState().newChat(plan.cwd);
    } finally {
      useApp.getState().updateSettings({ defaultHarness: previousDefault });
    }
    tabId = useApp.getState().activeTabId;
    if (!tabId) throw new Error("new chat did not select a tab");
    const testTabId = tabId;
    useApp.getState().setDraft(plan.prompt);
    await beforeDeadline(() => useApp.getState().send(), deadline, "timeout sending prompt");

    let answered = 0;
    for (;;) {
      const tab = useApp.getState().tabs[testTabId];
      const pending = tab?.chat.pending[0];
      if (pending) {
        answered += 1;
        if (pending.acpOptions) {
          const option = pending.acpOptions.find((entry) => entry.kind === "allow_once") ?? pending.acpOptions[0];
          if (!option) throw new Error("ACP permission has no options");
          await beforeDeadline(() => useApp.getState().respondAcp(pending.requestId, option.optionId), deadline, "timeout answering permission");
        } else {
          await beforeDeadline(() => useApp.getState().respond(pending.requestId, { behavior: "allow" }, false), deadline, "timeout answering permission");
        }
      }
      if (tab && tab.chat.status === "idle" && tab.chat.items.some((item) => item.kind === "turn_end")) break;
      if (tab?.chat.status === "exited") throw new Error("session exited before turn_end");
      if (Date.now() > deadline) throw new Error("timeout waiting for turn_end");
      await wait(100);
    }

    const tab = useApp.getState().tabs[testTabId];
    const items = tab.chat.items;
    const turnEnds = items.filter((item) => item.kind === "turn_end");
    const lastTurnEnd = turnEnds[turnEnds.length - 1];
    report.initModels = tab.chat.init?.models?.length ?? 0;
    report.permissionsAnswered = answered;
    Object.assign(report, itemReport(items));
    report.harness = tab.harness;
    report.sessionId = tab.chat.sessionId ?? null;
    report.acpConfigOptions = tab.chat.acp?.configOptions.map(({ id, currentValue }) => ({ id, currentValue })) ?? [];
    report.acpCommands = tab.chat.acp?.commands.length ?? 0;
    report.contextUsage = tab.chat.contextUsage ?? null;
    report.tabTitle = tab.title;
    report.notices = items.flatMap((item) => item.kind === "notice" ? [{ level: item.level, text: item.text }] : []);
    report.turnEnd = lastTurnEnd && lastTurnEnd.kind === "turn_end"
      ? { isError: lastTurnEnd.isError, durationMs: lastTurnEnd.durationMs, text: lastTurnEnd.text ?? null,
          interrupted: lastTurnEnd.interrupted ?? false, inputTokens: lastTurnEnd.inputTokens, outputTokens: lastTurnEnd.outputTokens }
      : null;
    report.authRequired = tab.chat.authRequired;
    report.authLoggedIn = useApp.getState().authLoggedIn;
    report.cliMode = tab.chat.cliMode;
    report.ok = true;

    if (plan.reopen && lastTurnEnd && !lastTurnEnd.isError) {
      try {
        const sessionId = tab.chat.sessionId;
        if (!sessionId) throw new Error("turn ended without a session id");
        const reopenDeadline = Date.now() + 30_000;
        let nextRefresh = 0;
        let summary = useApp.getState().sessions.find((session) => session.id === sessionId && session.harness === tab.harness);
        while (!summary) {
          if (Date.now() >= reopenDeadline) throw new Error("timeout waiting for session listing");
          if (Date.now() >= nextRefresh) {
            nextRefresh = Date.now() + 3000;
            if (tab.harness === "antigravity") await beforeDeadline(() => useApp.getState().refreshHarnessStatus(), reopenDeadline, "timeout waiting for session listing");
            else await beforeDeadline(() => useApp.getState().refreshSessions(), reopenDeadline, "timeout waiting for session listing");
          }
          summary = useApp.getState().sessions.find((session) => session.id === sessionId && session.harness === tab.harness);
          if (!summary) await wait(100);
        }
        const selectedSummary = summary;
        report.listedTitle = selectedSummary.title;
        report.listedCwd = selectedSummary.cwd;
        const replayDeadline = Date.now() + plan.timeoutMs;
        await beforeDeadline(() => useApp.getState().stopProcess(testTabId), replayDeadline, "timeout stopping session");
        useApp.setState((state) => {
          const tabs = { ...state.tabs };
          const sideChats = { ...state.sideChats };
          const rightPanels = { ...state.rightPanels };
          delete tabs[testTabId];
          delete sideChats[testTabId];
          delete rightPanels[testTabId];
          return { tabs, sideChats, rightPanels, activeTabId: state.activeTabId === testTabId ? null : state.activeTabId };
        });
        await beforeDeadline(() => useApp.getState().openSession(selectedSummary), replayDeadline, "timeout opening session");
        const reopenedId = useApp.getState().activeTabId;
        if (!reopenedId) throw new Error("reopening did not select a tab");
        for (;;) {
          const reopened = useApp.getState().tabs[reopenedId];
          if (reopened?.chat.status === "idle" && reopened.chat.items.some((item) => item.kind === "user" || item.kind === "assistant")) {
            report.reopened = { ...itemReport(reopened.chat.items), status: reopened.chat.status, sessionId: reopened.chat.sessionId ?? null };
            break;
          }
          if (reopened?.chat.status === "exited" || (reopened?.harness === "antigravity" && reopened.chat.status === "idle" && !reopened.live)) {
            const notice = [...reopened.chat.items].reverse().find((item) => item.kind === "notice" && item.level === "error");
            throw new Error(notice?.kind === "notice" ? notice.text : "reopened session exited");
          }
          if (Date.now() >= replayDeadline) throw new Error("timeout waiting for reopened session");
          await wait(100);
        }
      } catch (error) {
        report.reopenError = error instanceof Error ? error.message : String(error);
      }
    }
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    const tab = tabId ? useApp.getState().tabs[tabId] : undefined;
    if (tab) {
      Object.assign(report, itemReport(tab.chat.items));
      report.harness = tab.harness;
      report.sessionId = tab.chat.sessionId ?? null;
      report.acpConfigOptions = tab.chat.acp?.configOptions.map(({ id, currentValue }) => ({ id, currentValue })) ?? [];
      report.acpCommands = tab.chat.acp?.commands.length ?? 0;
      report.contextUsage = tab.chat.contextUsage ?? null;
      report.tabTitle = tab.title;
      report.notices = tab.chat.items.flatMap((item) => item.kind === "notice" ? [{ level: item.level, text: item.text }] : []);
      report.tabStatus = tab.chat.status;
    }
  }
  await invoke("selftest_report", { json: JSON.stringify(report) });
}
