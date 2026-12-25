import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { AcpSessionInfo, Bridge, HarnessCatalogChangedPayload } from "./bridge/types";
import { resolveEffectiveAcpOptions } from "./chat/acp-thought";
import {
  hiddenKimiIds,
  kimiIds,
  kimiImportCandidates,
  linkKimi,
  mergeKimi,
  unlinkKimi,
} from "./kimi";
import { useApp } from "./app-store";

const mock = createMockBridge("codex");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));

let storage: Map<string, string>;
let catalogChanged: (payload: HarnessCatalogChangedPayload) => void;

beforeAll(async () => {
  storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  mock.onHarnessCatalogChanged = async (listener) => {
    catalogChanged = listener;
    return () => {};
  };
  await useApp.getState().boot();
});

afterAll(() => vi.unstubAllGlobals());

it("refreshes CLI defaults without changing or restarting a running chat", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("kimi");
  app().newChat("/path/to/project");
  const id = app().activeTabId!;
  await app().setAcpConfig("mode", "yolo");
  app().setDraft("first message");
  await app().send();
  await vi.waitFor(() => expect(app().tabs[id].chat.status).toBe("idle"), { timeout: 3000 });
  const original = app().tabs[id];
  expect(original.chat.acp?.configOptions.find(o => o.id === "mode")?.currentValue).toBe("yolo");
  const query = vi.spyOn(mock, "harnessCatalog").mockResolvedValueOnce({
    models: [{ id: "new-model", name: "New model", thoughtLevels: ["low"] }],
    defaultModel: "new-model", defaultMode: "auto",
  });
  const start = vi.spyOn(mock, "acpStart");
  const stop = vi.spyOn(mock, "stopSession");
  const configure = vi.spyOn(mock, "acpSetConfig");
  const prompt = vi.spyOn(mock, "acpPrompt");
  try {
    catalogChanged({ harness: "kimi" });
    await vi.waitFor(() => expect(app().harnessCatalog.kimi?.defaultMode).toBe("auto"));
    const catalog = app().harnessCatalog.kimi!;
    const tab = app().tabs[id];
    expect(tab.live).toBe(true);
    expect(tab.chat.sessionId).toBe(original.chat.sessionId);
    expect(tab.chat.acp).toEqual(original.chat.acp);
    expect(tab.acpConfig).toEqual(original.acpConfig);
    const options = (live: boolean) => resolveEffectiveAcpOptions({
      harness: "kimi", live, liveOptions: tab.chat.acp?.configOptions,
      catalogConfigOptions: catalog.configOptions, defaultMode: catalog.defaultMode,
    }).options;
    expect(options(true).find(o => o.id === "mode")?.currentValue).toBe("yolo");
    expect(options(false).find(o => o.id === "mode")?.currentValue).toBe("auto");
    expect(options(false).find(o => o.id === "model")?.currentValue).toBe("new-model");
    expect(query).toHaveBeenCalledOnce();
    for (const call of [start, stop, configure, prompt]) expect(call).not.toHaveBeenCalled();
  } finally {
    for (const call of [query, start, stop, configure, prompt]) call.mockRestore();
    await app().stopProcess(id);
    unlinkKimi(original.chat.sessionId!);
    await app().refreshHarnessModels("kimi", true);
  }
});

it("follows refreshed CLI defaults only in unsent drafts that never picked a mode", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("kimi");
  app().newChat("/path/to/default-follow");
  const untouched = app().activeTabId!;
  app().newChat("/path/to/manual-mode");
  const manual = app().activeTabId!;
  await app().setAcpConfig("mode", "plan");
  const query = vi.spyOn(mock, "harnessCatalog").mockResolvedValue({
    models: [{ id: "flash", name: "Kimi K3.2 Flash", thoughtLevels: [] }],
    defaultModel: "flash", defaultMode: "auto",
  });
  const start = vi.spyOn(mock, "acpStart");
  try {
    catalogChanged({ harness: "kimi" });
    await vi.waitFor(() => expect(app().harnessCatalog.kimi?.defaultMode).toBe("auto"));
    // Neither draft is rewritten; the untouched one follows the new CLI default at send time.
    expect(app().tabs[untouched].acpConfig.mode).toBeUndefined();
    expect(app().tabs[manual].acpConfig.mode).toBe("plan");
    expect(start).not.toHaveBeenCalled();

    app().selectTab(untouched);
    app().setDraft("follow the CLI");
    await app().send();
    await vi.waitFor(() => expect(app().tabs[untouched].chat.status).toBe("idle"), { timeout: 3000 });
    // Following the CLI leaves the mode to the CLI itself instead of pinning a stale snapshot.
    expect(start.mock.lastCall?.[0].initialConfig.some((item) => item.configId === "mode")).toBe(false);

    app().selectTab(manual);
    app().setDraft("keep my choice");
    await app().send();
    await vi.waitFor(() => expect(app().tabs[manual].chat.status).toBe("idle"), { timeout: 3000 });
    expect(start.mock.lastCall?.[0].initialConfig).toEqual(
      expect.arrayContaining([{ configId: "mode", value: "plan" }]),
    );
  } finally {
    query.mockRestore();
    start.mockRestore();
    for (const id of [untouched, manual]) {
      const sessionId = app().tabs[id]?.chat.sessionId;
      await app().stopProcess(id);
      if (sessionId) unlinkKimi(sessionId);
    }
    await app().refreshHarnessModels("kimi", true);
  }
});

it.each(["", "new draft"])("preserves the composer on rejected first-send settings with newer input %j", async (newer) => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("kimi");
  app().newChat("/path/to/project");
  const id = app().activeTabId!;
  const start = vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
  const prompt = vi.spyOn(mock, "acpPrompt").mockImplementationOnce(async () => {
    if (newer) app().setDraft(newer);
    throw { code: "not_running" };
  });
  try {
    await app().setAcpConfig("mode", "plan");
    app().setDraft("first draft");
    await app().send();
    expect(prompt).toHaveBeenCalledOnce();
    expect(app().tabs[id].draft).toBe(newer || "first draft");
    if (!newer) expect(app().tabs[id].chat.items.some(item => item.kind === "user")).toBe(false);
  } finally {
    start.mockRestore();
    prompt.mockRestore();
    await app().stopProcess(id);
  }
});

it("keeps unconfirmed Kimi Code sessions out of Helm and only imports linked ones", async () => {
  const remoteSessions: AcpSessionInfo[] = [
    {
      sessionId: "kimi-older",
      cwd: "/path/to/project-a",
      title: "Older Kimi chat",
      updatedAt: "2026-01-01T10:00:00.000Z",
    },
    {
      sessionId: "kimi-newer",
      cwd: "/path/to/project-b",
      title: "Newer Kimi chat",
      updatedAt: "2026-01-02T10:00:00.000Z",
    },
    {
      sessionId: "kimi-side",
      cwd: "/path/to/project-b",
      title: "Hidden side chat",
      updatedAt: "2026-01-03T10:00:00.000Z",
    },
  ];
  const listSpy = vi
    .spyOn(mock, "acpListSessions")
    .mockImplementation(async (harness) => (harness === "kimi" ? remoteSessions : []));

  // Without explicit linking, Kimi sessions must not be bulk-imported on refresh.
  expect(kimiIds()).toEqual([]);
  expect(mergeKimi([], remoteSessions)).toEqual([]);
  await useApp.getState().refreshHarnessStatus();
  expect(useApp.getState().sessions.filter((s) => s.harness === "kimi")).toEqual([]);
  expect(useApp.getState().sessionsLoaded.kimi).toBe(true);

  // Candidates sort newest first and exclude hidden side-chat IDs.
  const hidden = hiddenKimiIds(["kimi:kimi-side", "opencode:other"]);
  const candidates = kimiImportCandidates(remoteSessions, hidden);
  expect(candidates.map((s) => s.sessionId)).toEqual(["kimi-newer", "kimi-older"]);

  // Linking only the chosen session imports it and removes it from future candidates.
  expect(linkKimi(["kimi-newer", "kimi-newer"])).toBe(true);
  expect(kimiIds()).toEqual(["kimi-newer"]);
  useApp.setState((state) => ({
    sessions: mergeKimi(state.sessions, [remoteSessions[1]]),
  }));
  expect(
    useApp
      .getState()
      .sessions.filter((s) => s.harness === "kimi")
      .map((s) => s.id),
  ).toEqual(["kimi-newer"]);
  expect(kimiImportCandidates(remoteSessions, hidden).map((s) => s.sessionId)).toEqual([
    "kimi-older",
  ]);

  // Deleting an archived Kimi session unlinks it locally so it can be re-imported later.
  const removeSpy = vi.spyOn(mock, "acpDeleteSessions");
  const deleteOriginalSpy = vi.spyOn(mock, "deleteSession");
  useApp.getState().toggleArchive("kimi-newer");
  expect(await useApp.getState().deleteArchivedSession("kimi-newer")).toBe(true);
  expect(kimiIds()).toEqual([]);
  expect(useApp.getState().sessions.filter((s) => s.harness === "kimi")).toEqual([]);
  expect(removeSpy).not.toHaveBeenCalled();
  expect(deleteOriginalSpy).not.toHaveBeenCalled();
  expect(kimiImportCandidates(remoteSessions, hidden).map((s) => s.sessionId)).toEqual([
    "kimi-newer",
    "kimi-older",
  ]);

  unlinkKimi("kimi-older");
  listSpy.mockRestore();
});

it("automatically links new and forked Kimi Code sessions created inside Helm", async () => {
  const app = useApp.getState;
  storage.clear();
  useApp.setState({ activeTabId: null });
  app().setHarness("kimi");
  app().newChat("/path/to/kimi-work");
  const main = app().activeTabId!;
  const forkSpy = vi.spyOn(mock, "acpForkSession");
  useApp.setState({ guard: null });
  app().setDraft("hello kimi");
  await app().send();
  await vi.waitFor(
    () => expect(app().tabs[main].chat.items.some((item) => item.kind === "turn_end")).toBe(true),
    { timeout: 3000 },
  );
  const createdId = app().tabs[main].chat.sessionId!;
  expect(kimiIds()).toContain(createdId);

  await app().forkAcpSession(main);
  expect(forkSpy).toHaveBeenCalledWith("kimi", createdId, "/path/to/kimi-work");
  const forkTab = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[forkTab].chat.status).toBe("idle"), { timeout: 3000 });
  const forkedId = app().tabs[forkTab].chat.sessionId!;
  expect(kimiIds()).toContain(forkedId);
  expect(app().sessions.some((s) => s.harness === "kimi" && s.id === forkedId)).toBe(true);

  await app().stopProcess(forkTab);
  await app().stopProcess(main);
  forkSpy.mockRestore();
});
