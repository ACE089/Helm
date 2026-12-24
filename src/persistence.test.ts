import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DRAFT_TTL_MS,
  DRAFTS_STORAGE_KEY,
  WORKSPACE_STATE_STORAGE_KEY,
  bindPersistenceFlushListeners,
  clearCommitDraft,
  clearMainDraft,
  clearSessionWorkspace,
  clearSideChatDraft,
  clearSideChatDraftsForSession,
  commitDraftKey,
  createDebouncedSaver,
  draftSessionKey,
  draftWelcomeKey,
  filterRestorableFileTabs,
  flushPendingPersistence,
  loadCommitDraft,
  loadDraftStore,
  loadMainDraft,
  loadSessionWorkspace,
  loadSideChatDraft,
  loadWorkspaceState,
  migrateMainDraft,
  rehydratePersistedAttachments,
  sanitizeAttachmentsForPersistence,
  saveCommitDraft,
  saveDraftStore,
  saveMainDraft,
  saveSessionWorkspace,
  saveSideChatDraft,
  saveWorkspaceState,
  setActiveWorkspaceSession,
  setWorkspaceOpenTabs,
  type StorageLike,
} from "./persistence";
import type { AttachmentItem, DraftSegment } from "./chat/composer-model";

function makeMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  flushPendingPersistence();
});

describe("draft persistence round-trips", () => {
  it("persists main composer text, quotes, mentions, and file-backed attachments while stripping base64 and clipboard images", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;
    const key = draftSessionKey("claude", "session-123");

    const attachments: AttachmentItem[] = [
      {
        id: "file-1",
        kind: "code",
        index: 1,
        name: "app.ts",
        path: "/path/to/workspace/src/app.ts",
        size: 1200,
      },
      {
        id: "img-disk",
        kind: "image",
        index: 2,
        name: "shot.png",
        path: "/path/to/workspace/shot.png",
        mediaType: "image/png",
        data: "BASE64_SHOULD_NEVER_PERSIST",
        previewUrl: "blob:http://localhost/should-not-persist",
      },
      {
        id: "img-clipboard",
        kind: "image",
        index: 3,
        name: "paste.png",
        mediaType: "image/png",
        data: "CLIPBOARD_BASE64_MUST_DROP",
      },
      {
        id: "vid-1",
        kind: "video",
        index: 4,
        name: "demo.mp4",
        path: "/path/to/workspace/demo.mp4",
        previewUrl: "helm-media://localhost/ephemeral-token",
      },
    ];
    const segments: DraftSegment[] = [
      { type: "quote", id: "q-1", text: "quoted snippet" },
      { type: "text", text: "Check " },
      { type: "mention", attachmentId: "file-1", label: "app.ts", path: "/path/to/workspace/src/app.ts", kind: "code" },
      { type: "mention", attachmentId: "img-clipboard", label: "图片 3", kind: "image" },
      { type: "mention", attachmentId: "img-disk", label: "图片 2", path: "/path/to/workspace/shot.png", kind: "image" },
    ];

    expect(saveMainDraft(key, { draft: "Check app.ts", segments, attachments }, { storage, now })).toBe(true);

    const raw = storage.data.get(DRAFTS_STORAGE_KEY)!;
    expect(raw).not.toContain("BASE64_SHOULD_NEVER_PERSIST");
    expect(raw).not.toContain("CLIPBOARD_BASE64_MUST_DROP");
    expect(raw).not.toContain("blob:http://localhost");
    expect(raw).not.toContain("helm-media://localhost/ephemeral-token");

    const loaded = loadMainDraft(key, { storage, now });
    expect(loaded).not.toBeNull();
    expect(loaded?.draft).toBe("Check app.ts");
    expect(loaded?.droppedEphemeralCount).toBe(1);
    expect(loaded?.attachments.map((a) => a.id)).toEqual(["file-1", "img-disk", "vid-1"]);
    // Mention pointing at dropped clipboard image is stripped automatically.
    expect(loaded?.segments.filter((s) => s.type === "mention").map((s) => s.attachmentId)).toEqual([
      "file-1",
      "img-disk",
    ]);

    const rehydrated = rehydratePersistedAttachments(loaded!.attachments);
    expect(rehydrated[1].data).toBeUndefined();
    expect(rehydrated[1].previewUrl).toBeUndefined();
    expect(rehydrated[1].path).toBe("/path/to/workspace/shot.png");

    // Empty save removes the entry cleanly.
    saveMainDraft(key, { draft: "", segments: [], attachments: [] }, { storage, now });
    expect(loadMainDraft(key, { storage, now })).toBeNull();

    // Direct helper check.
    const sanitized = sanitizeAttachmentsForPersistence(attachments);
    expect(sanitized.droppedEphemeralCount).toBe(1);
    expect(sanitized.persisted).toHaveLength(3);
  });

  it("migrates welcome drafts to a session key without overwriting a newer target draft", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;
    const welcome = draftWelcomeKey("/path/to/workspace/");
    const session = draftSessionKey("codex", "sess-new");

    saveMainDraft(welcome, { draft: "unsent welcome prompt" }, { storage, now });
    expect(migrateMainDraft(welcome, session, { storage, now })).toBe(true);
    expect(loadMainDraft(welcome, { storage, now })).toBeNull();
    expect(loadMainDraft(session, { storage, now })?.draft).toBe("unsent welcome prompt");

    // Older welcome draft must not clobber newer session draft.
    saveMainDraft(welcome, { draft: "stale welcome" }, { storage, now: now - 10_000 });
    saveMainDraft(session, { draft: "newer session draft" }, { storage, now });
    migrateMainDraft(welcome, session, { storage, now });
    expect(loadMainDraft(session, { storage, now })?.draft).toBe("newer session draft");
    expect(loadMainDraft(welcome, { storage, now })).toBeNull();

    clearMainDraft(session, { storage, now });
    expect(loadMainDraft(session, { storage, now })).toBeNull();
  });

  it("persists side-chat drafts/quotes and single-repo + multi-repo commit drafts independently", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;
    const sKey = draftSessionKey("antigravity", "sess-1");

    saveSideChatDraft(
      sKey,
      "thread-a",
      { draft: "follow up?", quotes: [{ id: "q1", text: "original line" }] },
      { storage, now },
    );
    saveSideChatDraft(sKey, "thread-b", { draft: "other thread" }, { storage, now });
    expect(loadSideChatDraft(sKey, "thread-a", { storage, now })?.quotes).toEqual([
      { id: "q1", text: "original line" },
    ]);
    clearSideChatDraft(sKey, "thread-a", { storage, now });
    expect(loadSideChatDraft(sKey, "thread-a", { storage, now })).toBeNull();
    expect(loadSideChatDraft(sKey, "thread-b", { storage, now })?.draft).toBe("other thread");
    clearSideChatDraftsForSession(sKey, { storage, now });
    expect(loadSideChatDraft(sKey, "thread-b", { storage, now })).toBeNull();

    // Single repo and multi-repo commit drafts are keyed distinctly.
    saveCommitDraft("/path/to/single", ".", "feat: single repo", { storage, now });
    saveCommitDraft("/path/to/multi", "services/a", "fix: service a", { storage, now });
    saveCommitDraft("/path/to/multi", "services/b", "chore: service b", { storage, now });
    expect(commitDraftKey("/path/to/multi/", "services/a")).toBe(
      commitDraftKey("/path/to/multi", "services/a"),
    );
    expect(loadCommitDraft("/path/to/single", ".", { storage, now })?.message).toBe("feat: single repo");
    expect(loadCommitDraft("/path/to/multi", "services/a", { storage, now })?.message).toBe("fix: service a");
    expect(loadCommitDraft("/path/to/multi", "services/b", { storage, now })?.message).toBe("chore: service b");
    clearCommitDraft("/path/to/multi", "services/a", { storage, now });
    expect(loadCommitDraft("/path/to/multi", "services/a", { storage, now })).toBeNull();
    expect(loadCommitDraft("/path/to/multi", "services/b", { storage, now })?.message).toBe("chore: service b");
  });
});

describe("TTL expiration, byte budget, quota eviction, and corruption resilience", () => {
  it("prunes expired drafts past the 7-day TTL while retaining fresh entries", () => {
    const storage = makeMemoryStorage();
    const base = 1_700_000_000_000;
    const oldKey = draftSessionKey("claude", "old");
    const freshKey = draftSessionKey("claude", "fresh");

    saveMainDraft(oldKey, { draft: "expired draft" }, { storage, now: base });
    saveMainDraft(freshKey, { draft: "fresh draft" }, { storage, now: base + DEFAULT_DRAFT_TTL_MS });

    const later = base + DEFAULT_DRAFT_TTL_MS + 1;
    expect(loadMainDraft(oldKey, { storage, now: later })).toBeNull();
    expect(loadMainDraft(freshKey, { storage, now: later })?.draft).toBe("fresh draft");
  });

  it("enforces maxBytes budget and evicts oldest records on QuotaExceededError without throwing", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;

    saveMainDraft(draftSessionKey("claude", "oldest"), { draft: "a".repeat(200) }, { storage, now: now - 3000 });
    saveMainDraft(draftSessionKey("claude", "middle"), { draft: "b".repeat(200) }, { storage, now: now - 2000 });
    saveMainDraft(draftSessionKey("claude", "newest"), { draft: "c".repeat(200) }, { storage, now: now - 1000 });

    // Force tight maxBytes budget -> keeps newest, drops oldest.
    const store = loadDraftStore({ storage, now });
    expect(saveDraftStore(store, { storage, now, maxBytes: 420 })).toBe(true);
    expect(loadMainDraft(draftSessionKey("claude", "oldest"), { storage, now })).toBeNull();
    expect(loadMainDraft(draftSessionKey("claude", "newest"), { storage, now })?.draft).toBe("c".repeat(200));

    // Simulate QuotaExceededError on first write only -> evicts oldest and retries cleanly.
    let calls = 0;
    const quotaStorage: StorageLike = {
      getItem: (k) => storage.getItem(k),
      setItem: (k, v) => {
        calls += 1;
        if (calls === 1) {
          const err = new Error("quota exceeded");
          err.name = "QuotaExceededError";
          throw err;
        }
        storage.setItem(k, v);
      },
    };
    expect(saveMainDraft(draftSessionKey("claude", "fresh"), { draft: "d".repeat(100) }, { storage: quotaStorage, now })).toBe(true);
    expect(calls).toBe(2);
    expect(loadMainDraft(draftSessionKey("claude", "fresh"), { storage, now })?.draft).toBe("d".repeat(100));
  });

  it("recovers safely from corrupted JSON, schema version mismatches, and malformed entries", () => {
    const storage = makeMemoryStorage();
    storage.data.set(DRAFTS_STORAGE_KEY, "{not-valid-json");
    expect(loadDraftStore({ storage })).toEqual({ version: 1, main: {}, side: {}, commit: {} });

    storage.data.set(DRAFTS_STORAGE_KEY, JSON.stringify({ version: 99, main: { a: { draft: "x", updatedAtMs: Date.now() } } }));
    expect(loadDraftStore({ storage })).toEqual({ version: 1, main: {}, side: {}, commit: {} });

    const now = 1_700_000_000_000;
    storage.data.set(
      DRAFTS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        main: {
          bad: { draft: 123, updatedAtMs: "nope" },
          good: { draft: "valid", segments: [{ type: "bad" }], attachments: [{ id: "no-path", kind: "image" }], updatedAtMs: now },
        },
        side: { broken: null },
        commit: { empty: { message: "   ", updatedAtMs: now } },
      }),
    );
    const recovered = loadDraftStore({ storage, now });
    expect(recovered.main.bad).toBeUndefined();
    expect(recovered.main.good?.draft).toBe("valid");
    expect(recovered.main.good?.attachments).toEqual([]);
    expect(recovered.side).toEqual({});
    expect(recovered.commit).toEqual({});

    // Preserves folded paste segments across persistence round-trip.
    const pasteKey = draftSessionKey("claude", "s-paste");
    const longBody = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    saveMainDraft(
      pasteKey,
      {
        draft: `Check ${longBody}`,
        segments: [
          { type: "text", text: "Check " },
          { type: "paste", id: "p-1", text: longBody },
        ],
        attachments: [],
      },
      { storage, now },
    );
    const loadedPaste = loadMainDraft(pasteKey, { storage, now });
    expect(loadedPaste?.segments).toEqual([
      { type: "text", text: "Check " },
      { type: "paste", id: "p-1", text: longBody },
    ]);

    storage.data.set(WORKSPACE_STATE_STORAGE_KEY, "corrupted");
    expect(loadWorkspaceState({ storage, now }).openTabs).toEqual([]);
  });
});

describe("workspace & session restore state", () => {
  it("persists active session, open tabs, file tabs, workbench width, and chat scroll position without auto-starting turns", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;
    const sKey = draftSessionKey("claude", "s-active");

    setActiveWorkspaceSession(
      { harness: "claude", sessionId: "s-active", cwd: "/path/to/workspace", title: "Fix bug" },
      { storage, now },
    );
    setWorkspaceOpenTabs(
      [
        { harness: "claude", sessionId: "s-active", cwd: "/path/to/workspace", title: "Fix bug" },
        { harness: "claude", sessionId: "s-active", cwd: "/path/to/workspace" }, // duplicate
        { harness: "codex", sessionId: "s-2", cwd: "/path/to/other", title: "Review" },
      ],
      { storage, now },
    );
    saveSessionWorkspace(
      sKey,
      {
        rightPanelOpen: true,
        rightPanelWidth: 540,
        activeWorkbenchTabKey: "files:src/app.ts",
        fileTabs: [
          { path: "src/app.ts", line: 42, endLine: 48, scrollTop: 312 },
          { path: "external:/tmp/shot.png", scrollTop: 0 },
          { path: "../escape.txt" },
          { path: "data:image/png;base64,abc" },
        ],
        chatScrollTop: 1280,
        chatAnchor: { index: 134, offset: -83.5 },
        chatAtBottom: false,
      },
      { storage, now },
    );

    const ws = loadWorkspaceState({ storage, now });
    expect(ws.activeSession?.sessionId).toBe("s-active");
    expect(ws.openTabs.map((t) => t.sessionId)).toEqual(["s-active", "s-2"]);

    const restored = loadSessionWorkspace(sKey, { storage, now })!;
    expect(restored.rightPanelOpen).toBe(true);
    expect(restored.rightPanelWidth).toBe(540);
    expect(restored.chatScrollTop).toBe(1280);
    expect(restored.chatAnchor).toEqual({ index: 134, offset: -83.5 });
    expect(restored.chatAtBottom).toBe(false);
    expect(restored.fileTabs).toEqual([
      { path: "src/app.ts", line: 42, endLine: 48, scrollTop: 312 },
      { path: "external:/tmp/shot.png", scrollTop: 0 },
    ]);

    expect(filterRestorableFileTabs(restored.fileTabs, { skipExternal: true })).toEqual([
      { path: "src/app.ts", line: 42, endLine: 48, scrollTop: 312 },
    ]);

    clearSessionWorkspace(sKey, { storage, now });
    expect(loadSessionWorkspace(sKey, { storage, now })).toBeNull();
    // Direct save with version mismatch rejected on read.
    saveWorkspaceState(
      { version: 1, openTabs: [], sessions: {}, updatedAtMs: now },
      { storage, now },
    );
    expect(loadWorkspaceState({ storage, now }).openTabs).toEqual([]);
  });
});

describe("debounced saver & lifecycle flush", () => {
  it("batches rapid edits and flushes synchronously on flush() and lifecycle events", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const saver = createDebouncedSaver(300);

    saver.schedule(() => calls.push("first"));
    vi.advanceTimersByTime(150);
    saver.schedule(() => calls.push("second"));
    vi.advanceTimersByTime(150);
    expect(calls).toEqual([]);
    expect(saver.hasPending()).toBe(true);

    saver.flush();
    expect(calls).toEqual(["second"]);
    expect(saver.hasPending()).toBe(false);

    // Lifecycle listener flushes pending savers on pagehide / visibilitychange hidden.
    const winListeners = new Map<string, () => void>();
    const docListeners = new Map<string, () => void>();
    const fakeWin = {
      addEventListener: (ev: string, cb: () => void) => winListeners.set(ev, cb),
      removeEventListener: (ev: string) => winListeners.delete(ev),
    } as unknown as Window;
    const fakeDoc = {
      visibilityState: "hidden",
      addEventListener: (ev: string, cb: () => void) => docListeners.set(ev, cb),
      removeEventListener: (ev: string) => docListeners.delete(ev),
    } as unknown as Document;

    const unbind = bindPersistenceFlushListeners(fakeWin, fakeDoc);
    saver.schedule(() => calls.push("on-pagehide"));
    winListeners.get("pagehide")?.();
    expect(calls).toEqual(["second", "on-pagehide"]);

    saver.schedule(() => calls.push("on-hidden"));
    docListeners.get("visibilitychange")?.();
    expect(calls).toEqual(["second", "on-pagehide", "on-hidden"]);

    saver.schedule(() => calls.push("cancelled"));
    saver.cancel();
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual(["second", "on-pagehide", "on-hidden"]);

    unbind();
    expect(winListeners.size).toBe(0);
    expect(docListeners.size).toBe(0);
  });

  it("caps a single oversized multi-paste draft without wiping unrelated tabs", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;
    const otherKey = draftSessionKey("claude", "other-tab");
    const bigKey = draftSessionKey("claude", "big-tab");

    expect(saveMainDraft(otherKey, { draft: "keep me safe" }, { storage, now, maxBytes: 8192 })).toBe(true);
    const hugeChunk = "中文日志".repeat(2000);
    expect(
      saveMainDraft(
        bigKey,
        {
          draft: hugeChunk,
          segments: [
            { type: "paste", id: "p1", text: hugeChunk },
            { type: "paste", id: "p2", text: hugeChunk },
          ],
        },
        { storage, now: now + 1000, maxBytes: 8192 },
      ),
    ).toBe(true);

    // Other tab's draft must survive intact.
    expect(loadMainDraft(otherKey, { storage, now: now + 1000 })?.draft).toBe("keep me safe");
  });
});
