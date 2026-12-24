import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { AcpSessionInfo, Bridge } from "./bridge/types";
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

beforeAll(async () => {
  storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  await useApp.getState().boot();
});

afterAll(() => vi.unstubAllGlobals());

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
