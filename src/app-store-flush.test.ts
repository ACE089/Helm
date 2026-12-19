import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, SessionEventPayload } from "./bridge/types";

const mockBridge = createMockBridge("guard-down");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "./app-store";

// Captured from boot(): the store's own session-event handler. Calling it is
// equivalent to the bridge delivering a process event; the events queue up in
// the store and are applied by the batched flush (hidden visibility -> 16 ms
// setTimeout), so events injected back-to-back land in the same batch.
let handleEvent: ((payload: SessionEventPayload) => void) | null = null;

const settleFlush = () => new Promise((resolve) => setTimeout(resolve, 40));

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  const originalOnSessionEvent = mockBridge.onSessionEvent.bind(mockBridge);
  vi.spyOn(mockBridge, "onSessionEvent").mockImplementation(async (handler) => {
    handleEvent = handler;
    return originalOnSessionEvent(handler);
  });
  await useApp.getState().boot();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps an injected prompt pending across Claude stream recovery until its own echo arrives", async () => {
  useApp.getState().newChat("/project");
  const tabId = useApp.getState().activeTabId!;
  const tab = () => useApp.getState().tabs[tabId];
  useApp.setState(({ tabs }) => ({
    tabs: { ...tabs, [tabId]: { ...tabs[tabId], injectedPrompts: ["follow up"] } },
  }));
  const echo = (content: string, isSynthetic: boolean) => handleEvent!({
    tabId, event: { kind: "cli", value: {
      type: "user", isReplay: true, isSynthetic, message: { role: "user", content },
    } },
  });
  echo("Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.", true);
  await settleFlush();
  expect(tab().injectedPrompts).toEqual(["follow up"]);
  echo("follow up", false);
  await settleFlush();
  expect(tab().injectedPrompts).toEqual([]);
  expect(tab().chat.items).toMatchObject([{ kind: "user", text: "follow up" }]);
});

describe("flushEvents tabs identity", () => {
  it("keeps state.tabs referentially identical when a batch touches no tab", async () => {
    useApp.getState().newChat("/Users/demo/flush-a");
    const tabId = useApp.getState().activeTabId!;
    await settleFlush();
    const tabsBefore = useApp.getState().tabs;
    const usageBefore = useApp.getState().harnessUsage;

    // Side-chat-only traffic for a real main tab (no side panel yet).
    handleEvent!({ tabId: `btw:${tabId}:sc-noise`, event: { kind: "stderr", line: "side noise" } });
    // Rate-limit refresh for a process whose tab no longer exists.
    handleEvent!({
      tabId: "tab-gone",
      event: { kind: "cli", value: { type: "rate_limit_event", rate_limit_info: { rate_limit_type: "five_hour", used_percentage: 42 } } },
    });
    await settleFlush();

    expect(useApp.getState().tabs).toBe(tabsBefore);
    // The batch was actually flushed: only the rate limits changed identity.
    expect(useApp.getState().harnessUsage).not.toBe(usageBefore);
    expect(useApp.getState().harnessUsage.claude?.windows).toMatchObject([{ key: "five_hour", usedPercent: 42 }]);
    expect(useApp.getState().tabs[tabId]).toBe(tabsBefore[tabId]);
  });

  it("returns a new tabs identity when a batch updates a tab", async () => {
    useApp.getState().newChat("/Users/demo/flush-b");
    const tabId = useApp.getState().activeTabId!;
    await settleFlush();
    const tabsBefore = useApp.getState().tabs;
    const tabBefore = tabsBefore[tabId];

    handleEvent!({ tabId, event: { kind: "stderr", line: "stream tail" } });
    await settleFlush();

    const tabsAfter = useApp.getState().tabs;
    expect(tabsAfter).not.toBe(tabsBefore);
    expect(tabsAfter[tabId]).not.toBe(tabBefore);
    expect(tabsAfter[tabId].chat.stderrTail).toContain("stream tail");
  });
});
