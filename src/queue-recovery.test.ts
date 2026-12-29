import { afterAll, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge } from "./bridge/types";
import type { AttachmentItem } from "./chat/composer-model";
import { TASK_STORAGE, readTasks } from "./tasks";
import { saveQueueImages } from "./chat/queue-images";

const bridge = createMockBridge("default");
vi.mock("./bridge", () => ({ bridge: new Proxy({} as Bridge, { get: (_, key) => bridge[key as keyof Bridge] }) }));
const bytes = new Map<string, string>();
vi.mock("./schedule-images", () => ({
  withImages: async (_mode: string, run: (store: object) => void, database: string) => {
    expect(database).toBe("helm-queue-images");
    run({
      put: (data: string, key: string) => bytes.set(key, data),
      delete: (key: string) => bytes.delete(key),
      get: (key: string) => {
        const request = { result: bytes.get(key), onsuccess: () => {} };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    });
    await Promise.resolve();
  },
}));

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("boots with image-only, mixed and unavailable rows in independent paused main and side queues", async () => {
  const image = (id: string): AttachmentItem => ({ id, kind: "image", mediaType: "image/png", name: id, index: 1 });
  const doc: AttachmentItem = { id: "doc", kind: "doc", path: "repo-b/notes.md", name: "notes.md", index: 1 };
  const initial = [{
    id: "main", cwd: "/path/to/workspace", harness: "claude", title: "Queue", lastActiveAt: 10, unread: false,
    queuedPrompts: ["", "missing"], queueHold: "uncertain",
    task: { queuedAttachments: [[image("one")], [image("gone")]], queuedIds: ["q1", "q2"] },
    sideQueues: [{
      id: "side", title: "Side", queuedPrompts: ["read"], queuedIds: ["q3"], queuedAttachments: [[doc, image("two")]],
    }],
  }];
  const storage = new Map([[TASK_STORAGE, JSON.stringify(initial)]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "hidden", documentElement: { dataset: {} } });
  await saveQueueImages(new Map(), new Map([["one", "AAAA"], ["two", "BBBB"]]));
  const send = vi.spyOn(bridge, "sendUserMessage").mockResolvedValue();
  const start = vi.spyOn(bridge, "startSession").mockResolvedValue();
  const { useApp } = await import("./app-store");
  const state = useApp.getState;
  await state().boot();
  const main = state().tabs.main;
  const side = state().sideChats.main.threads[0];
  expect(main.queueHold).toBe("uncertain");
  expect(main.task?.queuedImages?.[0][0].data).toBe("AAAA");
  expect(side.queueHold).toBe("restored");
  expect(side.queuedImages?.[0][0].data).toBe("BBBB");
  expect(side.queuedAttachments?.[0][0]).toEqual(doc);
  expect(state().rightPanels.main.tabs[0].threadId).toBe("side");
  state().removeQueuedPrompt(0, "main", "q1");
  await state().continueQueue("main");
  await state().sendQueuedNow(0, "main", "q2");
  expect(state().tabs.main.queuedPrompts).toEqual(["missing"]);
  expect(state().toast?.text).toContain("图片");
  expect(send).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(readTasks()[0].sideQueues?.[0].queuedPrompts).toEqual(["read"]);
  expect(storage.get(TASK_STORAGE)).not.toContain("BBBB");
  await vi.waitFor(() => expect(bytes.has("one")).toBe(false));
  state().clearSideChatQueuedPrompts("main", "side");
  state().toast!.action!.run();
  await saveQueueImages(new Map(), new Map());
  expect(bytes.get("two")).toBe("BBBB");
  state().clearSideChatQueuedPrompts("main", "side");
  await vi.waitFor(() => expect(bytes.size).toBe(0));
});
