import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { GitDiffHunk, RepoFileChange } from "../bridge/types";

export interface DiffBase {
  baseText: string;
  eol: "\r\n" | "\n";
  stamp: string;
}

interface DiffEdit {
  fullText: string;
  hunks: GitDiffHunk[];
}

interface DiffSource {
  tabId: string;
  cwd: string;
  repoRelPath: string;
  file: RepoFileChange;
}

interface DiffDraft extends DiffEdit, DiffBase {
  source: DiffSource;
  path: string;
  saving?: symbol;
  conflict?: boolean;
}

// Review may unmount when opening another file, a snapshot or the task center.
// Keep only unsaved buffers in memory, scoped to the workspace and main tab.
export const useDiffDrafts = create<Record<string, DiffDraft>>(() => ({}));

export function diffDraftKey(tabId: string, cwd: string, path: string): string {
  return JSON.stringify([tabId, cwd, path]);
}

function put(key: string, draft: DiffDraft | undefined) {
  const next = { ...useDiffDrafts.getState() };
  if (draft && (draft.saving || draft.conflict || draft.fullText !== draft.baseText)) next[key] = draft;
  else delete next[key];
  useDiffDrafts.setState(next, true);
}

export function editDiffDraft(source: DiffSource, base: DiffBase, edit: DiffEdit) {
  const { tabId, cwd, repoRelPath, file } = source;
  const path = file.workspaceRelPath || (repoRelPath && repoRelPath !== "." ? repoRelPath + "/" + file.path : file.path);
  const key = diffDraftKey(tabId, cwd, path);
  const current = useDiffDrafts.getState()[key];
  // A background refresh cannot advance the revision that authorized this edit.
  if (current) {
    put(key, { ...current, ...edit, conflict: current.conflict || current.stamp !== base.stamp });
  } else {
    const { baseText, eol, stamp } = base;
    put(key, { source, path, baseText, eol, stamp, ...edit });
  }
}

// File rows only need to rerender when a draft appears or disappears.
export function useDiffSources(tabId: string, cwd: string) {
  return useDiffDrafts(useShallow((state) => Object.values(state)
    .map((draft) => draft.source)
    .filter((source) => source.tabId === tabId && source.cwd === cwd)));
}

// A stash can rewrite files being edited in other tabs of the same workspace.
export function useWorkspaceDraftRepos(cwd: string) {
  return useDiffDrafts(useShallow((state) => new Set(Object.values(state)
    .filter(({ source }) => source.cwd === cwd)
    .map(({ source }) => source.repoRelPath))));
}

export function beginDiffSave(key: string, draft: DiffDraft) {
  if (draft.saving || useDiffDrafts.getState()[key] !== draft) return;
  const saving = Symbol();
  put(key, { ...draft, saving });
  return (result: { stamp: string } | { conflict: boolean }) => {
    const current = useDiffDrafts.getState()[key];
    if (current?.saving !== saving) return;
    // Keystrokes made during the write belong to a new revision of this draft.
    put(key, "stamp" in result
      ? { ...current, saving: undefined, conflict: false, baseText: draft.fullText, stamp: result.stamp }
      : { ...current, saving: undefined, conflict: current.conflict || result.conflict });
  };
}

export function discardDiffDraft(key: string, expected: DiffDraft) {
  if (useDiffDrafts.getState()[key] === expected) put(key, undefined);
}

export function tabDiffDrafts(tabId: string) {
  return Object.entries(useDiffDrafts.getState()).filter(([, draft]) => draft.source.tabId === tabId);
}
