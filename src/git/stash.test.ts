import { beforeEach, describe, expect, it, vi } from "vitest";
import { bridge } from "../bridge";
import { createMockBridge } from "../bridge/mock";
import { dropStashGroup, groupStashes, listStashGroups, restoreStashGroup, saveStashGroup, stashFiles } from "./stash";

vi.mock("../bridge", () => ({ bridge: {} }));
const cwd = "/path/to/workspace";
const repos = async () => (await bridge.gitWorkspaceSnapshot(cwd)).repos;
const groups = async () => listStashGroups(cwd, await repos());
const scope = async () => (await repos()).filter(r => r.totalChanged).slice(0, 2)
  .map(repo => ({ repo, paths: [stashFiles(repo)[0].path] }));

describe("feature stashes", () => {
  beforeEach(() => { Object.assign(bridge, createMockBridge("default")); });

  it("groups only the chosen files and keeps the remaining member after a partial pop", async () => {
    const targets = await scope();
    expect(targets).toHaveLength(2);
    const result = await saveStashGroup(cwd, targets, "checkout");
    expect(result.map(o => o.ok)).toEqual([true, true]);
    const after = await repos();
    for (const { repo, paths } of targets) {
      expect(stashFiles(after.find(r => r.relPath === repo.relPath)!))
        .toEqual(stashFiles(repo).filter(f => !paths.includes(f.path)));
    }
    const saved = await groups();
    expect(saved).toHaveLength(1);
    expect(saved[0].title).toBe("checkout");
    expect(saved[0].items).toHaveLength(2);
    expect(saved[0].items[0].entry.subject).not.toContain("[helm:");
    const [a, b] = saved[0].items;
    expect((await restoreStashGroup(cwd, [a], false))[0].ok).toBe(true);
    const remaining = await groups();
    expect(remaining[0].key).toBe(saved[0].key);
    expect(remaining[0].items.map(i => i.entry.oid)).toEqual([b.entry.oid]);
    expect((await restoreStashGroup(cwd, remaining[0].items, true))[0].ok).toBe(true);
    expect(await groups()).toHaveLength(1);
    for (const { repo } of targets) {
      const restored = (await repos()).find(r => r.relPath === repo.relPath)!;
      expect(stashFiles(restored)).toEqual(expect.arrayContaining(stashFiles(repo)));
    }
  });

  it("keeps identical names from separate actions and native Git stashes distinct", async () => {
    await saveStashGroup(cwd, await scope(), "work");
    await saveStashGroup(cwd, await scope(), "work");
    const saved = await groups();
    expect(saved.map(g => g.title)).toEqual(["work", "work"]);
    expect(saved[0].key).not.toBe(saved[1].key);
    expect(groupStashes(saved.flatMap(g => g.items))).toHaveLength(4);
  });

  it("reports a stale repository while leaving the other repository recoverable", async () => {
    const targets = await scope();
    targets[0].repo = { ...targets[0].repo, indexStamp: "stale" };
    expect((await saveStashGroup(cwd, targets, "")).map(o => o.ok)).toEqual([false, true]);
    const [saved] = await groups();
    expect(saved.items.map(i => i.repo.relPath)).toEqual([targets[1].repo.relPath]);
    expect(saved.title).not.toContain("[helm:");
    expect((await restoreStashGroup(cwd, saved.items, false))[0].ok).toBe(true);
    expect(await groups()).toEqual([]);
  });

  it("drops selected members of a feature stash without restoring working tree files", async () => {
    const targets = await scope();
    expect((await saveStashGroup(cwd, targets, "cleanup")).every(o => o.ok)).toBe(true);
    const afterSave = await repos();
    const [saved] = await groups();
    expect(saved.items).toHaveLength(2);

    // Drop only the first repository's entry; the second stays grouped and working trees stay untouched.
    const [first, second] = saved.items;
    expect((await dropStashGroup(cwd, [first]))[0].ok).toBe(true);
    const remaining = await groups();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].items.map(i => i.entry.oid)).toEqual([second.entry.oid]);

    // Drop the remaining entry; the group disappears and working trees still match afterSave.
    expect((await dropStashGroup(cwd, remaining[0].items))[0].ok).toBe(true);
    expect(await groups()).toEqual([]);
    const afterDrop = await repos();
    for (const { repo } of targets) {
      expect(stashFiles(afterDrop.find(r => r.relPath === repo.relPath)!))
        .toEqual(stashFiles(afterSave.find(r => r.relPath === repo.relPath)!));
    }
  });
});
