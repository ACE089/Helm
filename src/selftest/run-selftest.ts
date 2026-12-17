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
  extras: string[];
  sidePrompt: string;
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

    if (tab.harness === "antigravity" && lastTurnEnd && !lastTurnEnd.isError && !lastTurnEnd.interrupted) {
      const extras: Record<string, Record<string, unknown>> = {};
      report.extras = extras;
      let forkTabId: string | null = null;
      for (const name of plan.extras) {
        const details: Record<string, unknown> = { ok: false };
        extras[name] = details;
        let sideThreadId: string | undefined;
        let sideClosed = false;
        try {
          if (name === "usage") {
            await beforeDeadline(() => useApp.getState().refreshHarnessUsage(tab.harness, "force"), deadline, "timeout reading usage");
            const usage = useApp.getState().harnessUsage[tab.harness];
            if (!usage) throw new Error("usage unavailable");
            Object.assign(details, { ok: !usage.error,
              windows: usage.windows.map(({ key, group, label, usedPercent, resetsAtMs }) =>
                ({ key, group, label, usedPercent, resetsAtMs: resetsAtMs ?? null })), error: usage.error ?? null });
          } else if (name === "sidechat") {
            const mainItemCount = useApp.getState().tabs[testTabId].chat.items.length;
            details.mainItemCount = mainItemCount;
            await beforeDeadline(() => useApp.getState().sendSideChat(plan.sidePrompt, testTabId), deadline, "timeout sending side chat");
            let thread = useApp.getState().sideChats[testTabId]?.threads.find((item) => item.id === useApp.getState().sideChats[testTabId]?.activeId);
            sideThreadId = thread?.id;
            while (thread && !(thread.chat.status === "idle" && thread.chat.items.some((item) => item.kind === "turn_end"))) {
              if (thread.chat.status === "exited") throw new Error("side chat exited before turn_end");
              if (Date.now() >= deadline) throw new Error("timeout waiting for side chat");
              await wait(100);
              const panel = useApp.getState().sideChats[testTabId];
              thread = panel?.threads.find((item) => item.id === panel.activeId);
            }
            if (!thread) throw new Error("side chat thread missing");
            const forkSessionId = thread.acpSessionId ?? null;
            Object.assign(details, {
              threadItemKinds: thread.chat.items.map((item) => item.kind),
              answer: itemReport(thread.chat.items).assistantText.slice(0, 200), forkSessionId,
              mainItemCountAfter: useApp.getState().tabs[testTabId].chat.items.length,
              recordedInMeta: forkSessionId !== null && useApp.getState().workspace.acpSideSessionIds.includes(forkSessionId),
              listedInSidebar: useApp.getState().sessions.some((session) => session.id === forkSessionId),
            });
            if (!forkSessionId) throw new Error("side chat did not report a session id");
            useApp.getState().closeSideChatThread(thread.id, testTabId);
            sideClosed = true;
            details.closed = true;
            const closeDeadline = Date.now() + 10_000;
            while (forkSessionId && useApp.getState().workspace.acpSideSessionIds.includes(forkSessionId)) {
              if (Date.now() >= closeDeadline) {
                details.metaAfterClose = useApp.getState().workspace.acpSideSessionIds;
                throw new Error("timeout waiting for side chat cleanup");
              }
              await wait(100);
            }
            details.metaAfterClose = useApp.getState().workspace.acpSideSessionIds;
            details.stillListedByAgent = (await beforeDeadline(
              () => bridge.acpListSessions(tab.harness), Date.now() + plan.timeoutMs, "timeout listing after side chat close",
            )).some((session) => session.sessionId === forkSessionId);
            details.ok = true;
          } else if (name === "fork") {
            await beforeDeadline(() => useApp.getState().forkAcpSession(testTabId), deadline, "timeout forking session");
            forkTabId = useApp.getState().activeTabId;
            if (!forkTabId || forkTabId === testTabId) throw new Error("fork did not open a new tab");
            for (;;) {
              const fork = useApp.getState().tabs[forkTabId];
              if (fork?.chat.status === "idle" && fork.chat.items.some((item) => item.kind === "user" || item.kind === "assistant")) {
                const summary = itemReport(fork.chat.items);
                Object.assign(details, { ok: true, newSessionId: fork.chat.sessionId ?? null,
                  differsFromSource: fork.chat.sessionId !== tab.chat.sessionId,
                  itemKinds: summary.itemKinds, userTexts: summary.userTexts, title: fork.title });
                break;
              }
              if (!fork || fork.chat.status === "exited") throw new Error("fork session exited");
              if (Date.now() >= deadline) throw new Error("timeout waiting for fork replay");
              await wait(100);
            }
          } else if (name === "delete") {
            const fork = forkTabId ? useApp.getState().tabs[forkTabId] : undefined;
            const forkId = fork?.chat.sessionId;
            if (!forkId || !extras.fork?.ok) throw new Error("fork did not run successfully");
            if (!await beforeDeadline(() => useApp.getState().deleteArchivedSession(forkId), deadline, "timeout deleting fork")) {
              throw new Error(useApp.getState().toast?.text ?? "unable to delete fork");
            }
            const listed = await beforeDeadline(() => bridge.acpListSessions(tab.harness), deadline, "timeout listing after delete");
            Object.assign(details, { ok: true, deleted: true, stillListedByAgent: listed.some((session) => session.sessionId === forkId) });
          } else throw new Error(`unknown extra: ${name}`);
        } catch (error) {
          if (name === "sidechat" && !sideClosed) {
            const id = sideThreadId ?? useApp.getState().sideChats[testTabId]?.activeId;
            if (id) useApp.getState().closeSideChatThread(id, testTabId);
          }
          details.ok = false;
          details.error = error instanceof Error ? error.message : String(error);
        }
      }
    }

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
        if (!await beforeDeadline(() => useApp.getState().stopProcess(testTabId), replayDeadline, "timeout stopping session")) {
          throw new Error("session is still exiting");
        }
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
