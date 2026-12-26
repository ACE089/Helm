import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeIndexedDB } from "./fake-idb";
import type { DispatchProposal, Exchange } from "./ledger";

const row = (n: number, change: Partial<Exchange> = {}): Exchange => ({
  id: "r" + String(n).padStart(3, "0"), at: 1000 + Math.floor(n / 3), harness: "claude", prompt: "问题" + n, answer: "回答" + n,
  refs: [], jobs: [], finished: true, ...change,
});
const job = (n: number, change = {}) => ({
  id: "ref" + n, harness: "claude" as const, title: "t", cwd: "/work/app", nativeId: "native" + n, operation: "op" + n,
  message: "m", status: "done" as const, endedAt: 1, ...change,
});

async function boot(rows: (Exchange & { proposal?: DispatchProposal })[], version = 2) {
  vi.resetModules();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k),
  });
  const idb = installFakeIndexedDB();
  const unresolved = (r: Exchange) => !r.finished || r.jobs.some(j => !j.endedAt && j.status !== "removed");
  idb.seed(version >= 2 ? rows.map(r => ({ ...r, pending: unresolved(r) ? 1 : undefined })) : rows, version);
  const ledger = await import("./ledger");
  return { idb, ledger };
}

describe("Router ledger archive", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it("pages newest first by (at,id) without duplicates when many rows share a time", async () => {
    const rows = Array.from({ length: 75 }, (_, n) => row(n, { at: n < 40 ? 5000 : 6000 }));
    const { ledger } = await boot(rows);
    await ledger.loadLedger({});
    const state = ledger.useRouter.getState;
    expect(state().entries).toHaveLength(10);
    expect(state().entries.map(e => e.id)).toEqual(rows.slice(65).map(e => e.id));
    expect(state().hasMore).toBe(true);
    let added = await ledger.loadOlder(10);
    expect(added).toBe(10);
    while (state().hasMore) added += await ledger.loadOlder(10);
    const ids = state().entries.map(e => e.id);
    expect(new Set(ids).size).toBe(75);
    expect(ids).toEqual(rows.map(e => e.id));
    expect(await ledger.loadOlder()).toBe(0);
  });

  it("keeps an older unresolved job loaded without gaps in the paged stream", async () => {
    const old = row(0, { at: 1, jobs: [job(1, { endedAt: undefined, status: "running", tabId: "tab-1", operation: "op-old" })] });
    const rows = [old, ...Array.from({ length: 60 }, (_, n) => row(n + 1, { at: 100 + n }))];
    const { ledger } = await boot(rows);
    const tabs = { "tab-1": { task: { routerQueue: ["op-old"] } } } as never;
    await ledger.loadLedger(tabs);
    const state = ledger.useRouter.getState;
    expect(state().entries[0].id).toBe(old.id);
    expect(state().entries[0].jobs[0].status).toBe("queued");
    expect(state().entries).toHaveLength(11);
    expect(state().pageStart).toBe(rows[51].id);
    expect(ledger.pagedEntries(state()).map(e => e.id)).toEqual(rows.slice(51).map(e => e.id));
    await ledger.loadOlder(10);
    expect(ledger.pagedEntries(state())[0].id).toBe(rows[41].id);
    while (state().hasMore) await ledger.loadOlder(10);
    expect(state().entries.map(e => e.id)).toEqual(rows.map(e => e.id));
  });

  it("migrates a v1 database: indexes unresolved rows and settles interrupted ones", async () => {
    const stuck = row(1, { at: 10, finished: false, jobs: [job(1, { endedAt: undefined, status: "running" })] });
    const { ledger, idb } = await boot([stuck, row(2, { at: 20 })], 1);
    await ledger.loadLedger({});
    expect(idb.indexes().sort()).toEqual(["at_id", "pending"]);
    const [loaded] = ledger.useRouter.getState().entries;
    expect(loaded).toMatchObject({ id: stuck.id, finished: true, error: "上次对话已中断" });
    expect(loaded.jobs[0].status).toBe("stopped");
    await vi.waitFor(() => {
      expect(idb.rows().find(r => r.id === stuck.id).pending).toBeUndefined();
    }, { timeout: 2000, interval: 10 });
  });

  it("forgets sessions in rows that were never loaded and clears their summaries", async () => {
    const target = job(9, { nativeId: "gone" });
    const source = row(0, { at: 1, answer: "含结果", jobs: [target] });
    const summary = row(1, { at: 2, summaryOf: source.id, answer: "总结" });
    const rows = [source, summary, ...Array.from({ length: 40 }, (_, n) => row(n + 2, { at: 100 + n }))];
    const { ledger, idb } = await boot(rows);
    await ledger.loadLedger({});
    expect(ledger.useRouter.getState().entries.some(e => e.id === source.id)).toBe(false);
    await ledger.forgetSession("claude", undefined, "gone");
    const stored = (id: string) => idb.rows().find(r => r.id === id);
    await vi.waitFor(() => {
      expect(stored(source.id)).toMatchObject({ answer: "" });
      expect(stored(source.id).jobs[0]).toMatchObject({ status: "removed", message: "", title: "原会话已移除" });
      expect(stored(summary.id).answer).toBe("");
    }, { timeout: 2000, interval: 10 });
    expect(stored(rows[5].id).answer).toBe("回答5");
  });

  it("scrubs an already loaded summary when its source is only in the archive", async () => {
    const source = row(0, { at: 1, jobs: [job(9, { nativeId: "gone" })] });
    const rows = [source, ...Array.from({ length: 12 }, (_, n) => row(n + 1, { at: 100 + n }))];
    rows[12] = { ...rows[12], summaryOf: source.id, answer: "总结" };
    const { ledger } = await boot(rows);
    await ledger.loadLedger({});
    expect(ledger.useRouter.getState().entries.find(e => e.id === rows[12].id)?.answer).toBe("总结");
    await ledger.forgetSession("claude", undefined, "gone");
    expect(ledger.useRouter.getState().entries.find(e => e.id === rows[12].id)?.answer).toBe("");
  });

  it("drops confirmations from another topic when rows are loaded", async () => {
    const proposal = { target: { id: "t", harness: "claude" as const, title: "t", cwd: "/w" }, message: "m", create: false };
    const rows = [row(0, { at: 1, topic: "old", proposals: [proposal] }), ...Array.from({ length: 12 }, (_, n) => row(n + 1, { at: 100 + n }))];
    const { ledger, idb } = await boot([...rows, { ...row(20, { at: 200, topic: "current" }), proposal }]);
    localStorage.setItem("helm.router.v1", JSON.stringify({ path: "/r", roots: ["/r"], harness: "claude", topic: "current" }));
    vi.resetModules();
    const fresh = await import("./ledger");
    await fresh.loadLedger({});
    expect(fresh.useRouter.getState().entries.find(e => e.id === "r020")?.proposals).toEqual([proposal]);
    while (fresh.useRouter.getState().hasMore) await fresh.loadOlder(5);
    expect(fresh.useRouter.getState().entries.find(e => e.id === "r000")?.proposals).toBeUndefined();
    void ledger; void idb;
  });

  it("searches the archive on demand, scoped to the Router path, without ids or links", async () => {
    const rows = [
      row(0, { at: 1, path: "/r/one", prompt: "旧的部署计划", answer: "见 [[session:abc]] password=hunter2 部署完成" }),
      row(1, { at: 2, path: "/r/two", prompt: "另一个部署" }),
      row(2, { at: 3, path: "/r/one", prompt: "总结部署", summaryOf: "r000" }),
      row(3, { at: 4, path: "/r/one", prompt: "当前部署" }),
    ];
    const { ledger } = await boot(rows);
    await ledger.loadLedger({});
    const hits = await ledger.searchArchive("部署", "/r/one", "r003");
    expect(hits.map(h => h.role)).toEqual(["user", "router"]);
    const text = JSON.stringify(hits);
    expect(text).not.toMatch(/session:|hunter2|r00\d/);
    expect(text).toContain("[会话]");
  });
});
