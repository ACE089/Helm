import { describe, expect, it } from "vitest";
import {
  applyMarkFileRead,
  applyMarkHunkRead,
  getFileReadStatus,
  isFileRead,
  isHunkRead,
  summarizeReadProgress,
} from "./read-progress";

describe("review/read-progress", () => {
  it("marks file read and auto-invalidates to stale_updated when worktreeHash changes", () => {
    const entry = applyMarkFileRead(undefined, {
      sessionKey: "s1",
      workspaceRelPath: "src/a.ts",
      read: true,
      worktreeHash: "blob-v1",
      hunkFingerprints: ["fp1", "fp2"],
      now: 1000,
    });

    expect(getFileReadStatus(entry, { worktreeHash: "blob-v1" })).toBe("read");
    expect(isFileRead(entry, { worktreeHash: "blob-v1" })).toBe(true);
    expect(isHunkRead(entry, "fp1", { worktreeHash: "blob-v1" })).toBe(true);

    // AI edits file again -> worktreeHash changes -> automatically invalidated to unread / stale_updated!
    expect(getFileReadStatus(entry, { worktreeHash: "blob-v2" })).toBe("stale_updated");
    expect(isFileRead(entry, { worktreeHash: "blob-v2" })).toBe(false);
    // Changed hunk fingerprint is unread; untouched hunk fingerprint remains known
    expect(isHunkRead(entry, "fp1-edited", { worktreeHash: "blob-v2" })).toBe(false);
  });

  it("auto-invalidates via diffFingerprint fallback when worktreeHash is null", () => {
    const entry = applyMarkFileRead(undefined, {
      sessionKey: "s1",
      workspaceRelPath: "src/new-untracked.ts",
      read: true,
      worktreeHash: null,
      diffFingerprint: "diff-v1",
    });

    expect(getFileReadStatus(entry, { worktreeHash: null, diffFingerprint: "diff-v1" })).toBe("read");
    expect(getFileReadStatus(entry, { worktreeHash: null, diffFingerprint: "diff-v2" })).toBe("stale_updated");
  });

  it("promotes to full read when last hunk is checked and degrades to partial when one hunk is unchecked", () => {
    const allFps = ["h1", "h2"];
    const afterH1 = applyMarkHunkRead(undefined, {
      sessionKey: "s1",
      workspaceRelPath: "src/b.ts",
      hunkFingerprint: "h1",
      read: true,
      worktreeHash: "blob-1",
      allHunkFingerprints: allFps,
      now: 1000,
    });
    expect(getFileReadStatus(afterH1, { worktreeHash: "blob-1", hunkFingerprints: allFps })).toBe("partial");
    expect(isHunkRead(afterH1, "h1", { worktreeHash: "blob-1" })).toBe(true);
    expect(isHunkRead(afterH1, "h2", { worktreeHash: "blob-1" })).toBe(false);

    const afterH2 = applyMarkHunkRead(afterH1, {
      sessionKey: "s1",
      workspaceRelPath: "src/b.ts",
      hunkFingerprint: "h2",
      read: true,
      worktreeHash: "blob-1",
      allHunkFingerprints: allFps,
      now: 2000,
    });
    expect(afterH2.fileRead).toBe(true);
    expect(getFileReadStatus(afterH2, { worktreeHash: "blob-1", hunkFingerprints: allFps })).toBe("read");

    // Uncheck h1 -> only h2 stays read
    const afterUncheckH1 = applyMarkHunkRead(afterH2, {
      sessionKey: "s1",
      workspaceRelPath: "src/b.ts",
      hunkFingerprint: "h1",
      read: false,
      worktreeHash: "blob-1",
      allHunkFingerprints: allFps,
      now: 3000,
    });
    expect(afterUncheckH1.fileRead).toBe(false);
    expect(isHunkRead(afterUncheckH1, "h1", { worktreeHash: "blob-1" })).toBe(false);
    expect(isHunkRead(afterUncheckH1, "h2", { worktreeHash: "blob-1" })).toBe(true);
    expect(getFileReadStatus(afterUncheckH1, { worktreeHash: "blob-1", hunkFingerprints: allFps })).toBe("partial");
  });

  it("summarizes read progress across multiple files", () => {
    const entries = {
      "src/a.ts": applyMarkFileRead(undefined, {
        sessionKey: "s1",
        workspaceRelPath: "src/a.ts",
        read: true,
        worktreeHash: "h-a1",
      }),
      "src/b.ts": applyMarkFileRead(undefined, {
        sessionKey: "s1",
        workspaceRelPath: "src/b.ts",
        read: true,
        worktreeHash: "h-b1",
      }),
    };

    const summary = summarizeReadProgress(
      [
        { workspaceRelPath: "src/a.ts", worktreeHash: "h-a1" },
        { workspaceRelPath: "src/b.ts", worktreeHash: "h-b2" }, // changed!
        { workspaceRelPath: "src/c.ts", worktreeHash: "h-c1" },
      ],
      entries,
    );

    expect(summary.totalCount).toBe(3);
    expect(summary.readCount).toBe(1);
    expect(summary.updatedCount).toBe(1);
    expect(summary.statuses).toEqual({
      "src/a.ts": "read",
      "src/b.ts": "stale_updated",
      "src/c.ts": "unread",
    });
  });
});
