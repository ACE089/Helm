import { normalizeReviewPath } from "./ledger";

export interface FileReadEntry {
  sessionKey: string;
  workspaceRelPath: string;
  /** True when the entire file was explicitly marked read (or all hunks were read). */
  fileRead: boolean;
  /** Working-tree blob hash when marked read; mismatch auto-invalidates to unread/stale_updated. */
  worktreeHash: string | null;
  /** Fallback content fingerprint when worktreeHash is unavailable (e.g. untracked files). */
  diffFingerprint: string | null;
  /** Map of hunkFingerprint -> timestamp when marked read. */
  readHunks: Record<string, number>;
  updatedAtMs: number;
}

export type FileReadStatus = "unread" | "read" | "stale_updated" | "partial";

export interface FileReadCheckOptions {
  worktreeHash?: string | null;
  diffFingerprint?: string | null;
  hunkFingerprints?: readonly string[];
}

export interface ReadProgressSummary {
  readCount: number;
  totalCount: number;
  updatedCount: number;
  statuses: Record<string, FileReadStatus>;
}

function isFileSignatureStale(
  entry: FileReadEntry,
  opts?: { worktreeHash?: string | null; diffFingerprint?: string | null },
): boolean {
  const currentHash = opts?.worktreeHash ?? null;
  const currentDiffFp = opts?.diffFingerprint ?? null;

  if (currentHash && entry.worktreeHash) {
    return currentHash !== entry.worktreeHash;
  }
  if (currentDiffFp && entry.diffFingerprint) {
    return currentDiffFp !== entry.diffFingerprint;
  }
  return false;
}

/**
 * Determine the read status of a file.
 * Automatically invalidates to "stale_updated" (counted as unread) whenever `worktreeHash`
 * or hunk fingerprints change after AI edits the file again.
 */
export function getFileReadStatus(
  entry: FileReadEntry | undefined,
  opts?: FileReadCheckOptions,
): FileReadStatus {
  if (!entry) return "unread";

  if (entry.fileRead) {
    if (isFileSignatureStale(entry, opts)) {
      return "stale_updated";
    }
    const fps = opts?.hunkFingerprints;
    if (fps && fps.length > 0 && !entry.worktreeHash && !entry.diffFingerprint) {
      // If neither hash was captured at mark time, verify against stored readHunks when present
      const storedKeys = Object.keys(entry.readHunks);
      if (storedKeys.length > 0) {
        const matched = fps.filter((fp) => fp in entry.readHunks).length;
        if (matched === 0) return "stale_updated";
        if (matched < fps.length) return "partial";
      }
    }
    return "read";
  }

  const storedHunkCount = Object.keys(entry.readHunks).length;
  if (storedHunkCount === 0) return "unread";

  const fps = opts?.hunkFingerprints;
  if (fps && fps.length > 0) {
    let matched = 0;
    for (const fp of fps) {
      if (fp in entry.readHunks) matched += 1;
    }
    if (matched === fps.length) return "read";
    if (matched > 0) return "partial";
    // User had previously read hunks of this file, and none match anymore -> file changed!
    return "stale_updated";
  }

  if (isFileSignatureStale(entry, opts)) {
    return "stale_updated";
  }

  return "partial";
}

export function isFileRead(
  entry: FileReadEntry | undefined,
  opts?: FileReadCheckOptions,
): boolean {
  return getFileReadStatus(entry, opts) === "read";
}

/**
 * Determine whether a single hunk is currently considered read.
 * A hunk whose fingerprint changed after AI edited it will not match `readHunks` and will be
 * automatically invalidated if `fileRead` became stale.
 */
export function isHunkRead(
  entry: FileReadEntry | undefined,
  hunkFp: string,
  opts?: { worktreeHash?: string | null; diffFingerprint?: string | null },
): boolean {
  if (!entry) return false;
  if (entry.fileRead && !isFileSignatureStale(entry, opts)) {
    return true;
  }
  return hunkFp in entry.readHunks;
}

export function applyMarkFileRead(
  _prev: FileReadEntry | undefined,
  params: {
    sessionKey: string;
    workspaceRelPath: string;
    read: boolean;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    hunkFingerprints?: readonly string[];
    now?: number;
  },
): FileReadEntry {
  const now = params.now ?? Date.now();
  const normPath = normalizeReviewPath(params.workspaceRelPath);
  if (!params.read) {
    return {
      sessionKey: params.sessionKey,
      workspaceRelPath: normPath,
      fileRead: false,
      worktreeHash: params.worktreeHash ?? null,
      diffFingerprint: params.diffFingerprint ?? null,
      readHunks: {},
      updatedAtMs: now,
    };
  }

  const readHunks: Record<string, number> = {};
  for (const fp of params.hunkFingerprints ?? []) {
    readHunks[fp] = now;
  }

  return {
    sessionKey: params.sessionKey,
    workspaceRelPath: normPath,
    fileRead: true,
    worktreeHash: params.worktreeHash ?? null,
    diffFingerprint: params.diffFingerprint ?? null,
    readHunks,
    updatedAtMs: now,
  };
}

export function applyMarkHunkRead(
  prev: FileReadEntry | undefined,
  params: {
    sessionKey: string;
    workspaceRelPath: string;
    hunkFingerprint: string;
    read: boolean;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    allHunkFingerprints?: readonly string[];
    now?: number;
  },
): FileReadEntry {
  const now = params.now ?? Date.now();
  const normPath = normalizeReviewPath(params.workspaceRelPath);

  const stalePrev = prev ? isFileSignatureStale(prev, params) : false;
  let nextReadHunks: Record<string, number> = stalePrev ? {} : { ...(prev?.readHunks ?? {}) };

  // If the whole file was previously marked read (and valid) and the user unchecks one hunk,
  // expand the remaining hunks so only that one hunk becomes unread.
  if (!params.read && prev?.fileRead && !stalePrev && params.allHunkFingerprints) {
    for (const fp of params.allHunkFingerprints) {
      if (fp !== params.hunkFingerprint && !(fp in nextReadHunks)) {
        nextReadHunks[fp] = prev.updatedAtMs;
      }
    }
  }

  if (params.read) {
    nextReadHunks[params.hunkFingerprint] = now;
  } else {
    delete nextReadHunks[params.hunkFingerprint];
  }

  const allFps = params.allHunkFingerprints;
  const allRead = Boolean(
    allFps && allFps.length > 0 && allFps.every((fp) => fp in nextReadHunks),
  );

  return {
    sessionKey: params.sessionKey,
    workspaceRelPath: normPath,
    fileRead: allRead,
    worktreeHash: params.worktreeHash ?? prev?.worktreeHash ?? null,
    diffFingerprint: params.diffFingerprint ?? prev?.diffFingerprint ?? null,
    readHunks: nextReadHunks,
    updatedAtMs: now,
  };
}

export function summarizeReadProgress(
  files: readonly {
    workspaceRelPath: string;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    hunkFingerprints?: readonly string[];
  }[],
  entriesByPath: Record<string, FileReadEntry> | undefined,
): ReadProgressSummary {
  const statuses: Record<string, FileReadStatus> = {};
  let readCount = 0;
  let updatedCount = 0;

  for (const file of files) {
    const normPath = normalizeReviewPath(file.workspaceRelPath);
    const entry = entriesByPath?.[normPath];
    const status = getFileReadStatus(entry, {
      worktreeHash: file.worktreeHash,
      diffFingerprint: file.diffFingerprint,
      hunkFingerprints: file.hunkFingerprints,
    });
    statuses[normPath] = status;
    if (status === "read") readCount += 1;
    else if (status === "stale_updated") updatedCount += 1;
  }

  return {
    readCount,
    totalCount: files.length,
    updatedCount,
    statuses,
  };
}
