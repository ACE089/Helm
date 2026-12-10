import { create } from "zustand";
import { isAbortError } from "../abort-error";
import type { GitFileDiff } from "../bridge/types";
import {
  buildCommitMessagePrompt,
  DEFAULT_MAX_DIFF_FILES,
  DEFAULT_MAX_TOTAL_DIFF_CHARS,
  formatGitFileDiffSnippet,
  type CommitFileContext,
} from "./commit-message";

/**
 * Commit-message generation for the Review pane: the drafts, the in-flight generations, and the
 * task that runs one.
 *
 * All of it lives here, outside `ReviewPane`, on purpose. The pane unmounts whenever the workbench
 * is collapsed, another workbench tab is selected or the main chat goes fullscreen. A generation
 * used to be cancelled by that unmount and its result dropped; now the task outlives the pane and
 * the pane simply reads the current state when it comes back.
 */

/** The selected files of one repo, as the pane sees them. */
export type CommitGenFile = Pick<
  CommitFileContext,
  "path" | "oldPath" | "status" | "hasStaged" | "hasUnstaged" | "additions" | "deletions"
>;

export interface CommitGenRequest {
  tabId: string;
  /** Workspace cwd of the tab. Diffs are read relative to it. */
  cwd: string;
  repo: { relPath: string; name: string; absPath: string; branch: string };
  files: CommitGenFile[];
}

export interface CommitGenTask {
  /** Workspace cwd the request was made for. */
  cwd: string;
  startedAtMs: number;
  phase: "collecting" | "generating";
  /** CLI retries so far: the provider took the request but never answered. */
  retries: number;
}

export interface CommitGenState {
  /** Draft commit message per repo, per tab: `drafts[tabId][repoRelPath]`. */
  drafts: Record<string, Record<string, string>>;
  /** In-flight generation per repo, per tab. */
  tasks: Record<string, Record<string, CommitGenTask>>;
  /** The generation that finished last, so the pane can put the caret at the end of it. */
  focusRequests: Record<string, { repoRelPath: string; seq: number }>;
}

/** What the task needs from the app. Passed in so this module stays free of `app-store`. */
export interface CommitGenDeps {
  fetchFileDiff: (
    cwd: string,
    repoRelPath: string,
    filePath: string,
    staged: boolean,
    untracked: boolean,
  ) => Promise<GitFileDiff>;
  generate: (params: {
    cwd: string;
    prompt: string;
    tabId: string;
    signal: AbortSignal;
    onRetry?: (attempt: number) => void;
  }) => Promise<string>;
  /** Current workspace of the tab; null once the tab is closed. */
  tabCwd: (tabId: string) => string | null;
  notify: (text: string, level: "info" | "warn" | "error") => void;
}

interface RunningTask {
  request: CommitGenRequest;
  controller: AbortController;
  view: CommitGenTask;
}

export const useCommitGenStore = create<CommitGenState>(() => ({
  drafts: {},
  tasks: {},
  focusRequests: {},
}));

const running = new Map<string, RunningTask>();

const EMPTY_DRAFTS: Record<string, string> = {};
const EMPTY_TASKS: Record<string, CommitGenTask> = {};

const taskKey = (tabId: string, repoRelPath: string): string => `${tabId}\n${repoRelPath}`;

/** `root[tabId][key] = value`, immutably; `null` removes the entry and empty tabs with it. */
function withEntry<T>(
  root: Record<string, Record<string, T>>,
  tabId: string,
  key: string,
  value: T | null,
): Record<string, Record<string, T>> {
  const repoMap = { ...(root[tabId] ?? {}) };
  if (value === null) delete repoMap[key];
  else repoMap[key] = value;
  const next = { ...root };
  if (Object.keys(repoMap).length === 0) delete next[tabId];
  else next[tabId] = repoMap;
  return next;
}

export function useCommitDrafts(tabId: string): Record<string, string> {
  return useCommitGenStore((state) => state.drafts[tabId] ?? EMPTY_DRAFTS);
}

export function useCommitGenTasks(tabId: string): Record<string, CommitGenTask> {
  return useCommitGenStore((state) => state.tasks[tabId] ?? EMPTY_TASKS);
}

export function useCommitFocusRequest(tabId: string): { repoRelPath: string; seq: number } | null {
  return useCommitGenStore((state) => state.focusRequests[tabId] ?? null);
}

export function readCommitDraft(tabId: string, repoRelPath: string): string {
  return useCommitGenStore.getState().drafts[tabId]?.[repoRelPath] ?? "";
}

export function setCommitDraft(tabId: string, repoRelPath: string, text: string): void {
  const value = text === "" ? null : text;
  useCommitGenStore.setState((state) => ({
    drafts: withEntry(state.drafts, tabId, repoRelPath, value),
  }));
}

/** Stops one generation. Returns whether there was one to stop. */
export function cancelCommitGeneration(tabId: string, repoRelPath: string): boolean {
  const key = taskKey(tabId, repoRelPath);
  const task = running.get(key);
  if (!task) return false;
  // Drop it first so its own completion path sees it is no longer the current task.
  running.delete(key);
  task.controller.abort();
  useCommitGenStore.setState((state) => ({
    tasks: withEntry(state.tasks, tabId, repoRelPath, null),
  }));
  return true;
}

/** Stops every generation of a tab. Drafts are kept. */
export function cancelCommitGenerations(tabId: string): void {
  for (const task of [...running.values()]) {
    if (task.request.tabId === tabId) {
      cancelCommitGeneration(tabId, task.request.repo.relPath);
    }
  }
}

/** The tab is gone (closed, or its workspace replaced): stop its generations and drop its drafts. */
export function disposeCommitGen(tabId: string): void {
  cancelCommitGenerations(tabId);
  useCommitGenStore.setState((state) => {
    if (!state.drafts[tabId] && !state.focusRequests[tabId]) return state;
    const drafts = { ...state.drafts };
    delete drafts[tabId];
    const focusRequests = { ...state.focusRequests };
    delete focusRequests[tabId];
    return { drafts, focusRequests };
  });
}

/** Starts generating a commit message for one repo, replacing any generation already running. */
export function startCommitGeneration(request: CommitGenRequest, deps: CommitGenDeps): void {
  const { tabId } = request;
  const repoRelPath = request.repo.relPath;
  if (!request.cwd || request.files.length === 0) return;

  cancelCommitGeneration(tabId, repoRelPath);

  const task: RunningTask = {
    request,
    controller: new AbortController(),
    view: { cwd: request.cwd, startedAtMs: Date.now(), phase: "collecting", retries: 0 },
  };
  running.set(taskKey(tabId, repoRelPath), task);
  useCommitGenStore.setState((state) => ({
    tasks: withEntry(state.tasks, tabId, repoRelPath, task.view),
  }));

  void runCommitGeneration(task, deps);
}

async function runCommitGeneration(task: RunningTask, deps: CommitGenDeps): Promise<void> {
  const { request, controller } = task;
  const { tabId } = request;
  const repoRelPath = request.repo.relPath;
  const key = taskKey(tabId, repoRelPath);

  // False once this repo has a newer generation or was cancelled.
  const isCurrent = () => running.get(key) === task && !controller.signal.aborted;
  // The tab was closed or pointed at another workspace while this generation ran.
  const tabMoved = () => deps.tabCwd(tabId) !== request.cwd;

  const setTask = (patch: Partial<CommitGenTask>) => {
    if (!isCurrent()) return;
    useCommitGenStore.setState((state) => {
      const current = state.tasks[tabId]?.[repoRelPath];
      if (!current) return state;
      return { tasks: withEntry(state.tasks, tabId, repoRelPath, { ...current, ...patch }) };
    });
  };

  try {
    const files: CommitFileContext[] = request.files.map((file) => ({ ...file }));
    await collectDiffSnippets(files, request, deps, isCurrent);
    if (!isCurrent() || tabMoved()) return;

    const prompt = buildCommitMessagePrompt({
      repoName: request.repo.name,
      branch: request.repo.branch,
      files,
    });
    setTask({ phase: "generating" });

    const generated = await deps.generate({
      cwd: request.repo.absPath || request.cwd,
      prompt,
      tabId,
      signal: controller.signal,
      onRetry: (attempt) => setTask({ retries: attempt }),
    });
    if (!isCurrent() || tabMoved()) return;

    useCommitGenStore.setState((state) => ({
      drafts: withEntry(state.drafts, tabId, repoRelPath, generated),
      focusRequests: {
        ...state.focusRequests,
        [tabId]: { repoRelPath, seq: (state.focusRequests[tabId]?.seq ?? 0) + 1 },
      },
    }));
  } catch (err) {
    // A cancelled or superseded generation is not a failure, and a closed tab hears nothing.
    if (!isCurrent() || isAbortError(err) || tabMoved()) return;
    deps.notify(`生成提交信息失败：${errorText(err)}`, "error");
  } finally {
    if (running.get(key) === task) {
      running.delete(key);
      useCommitGenStore.setState((state) => ({
        tasks: withEntry(state.tasks, tabId, repoRelPath, null),
      }));
    }
  }
}

/**
 * Attaches a diff excerpt to as many files as fit the prompt's budget. Files beyond the budget stay
 * in the prompt as summary lines only. A file whose diff cannot be read keeps its summary line.
 */
async function collectDiffSnippets(
  files: CommitFileContext[],
  request: CommitGenRequest,
  deps: CommitGenDeps,
  isCurrent: () => boolean,
): Promise<void> {
  const { cwd, repo } = request;
  const stagedByPath = new Map(files.filter((f) => f.hasStaged).map((f) => [f.path, f]));
  const unstagedByPath = new Map(files.filter((f) => f.hasUnstaged).map((f) => [f.path, f]));

  const maxFetchBudget = Math.ceil(DEFAULT_MAX_TOTAL_DIFF_CHARS * 1.25);
  const fetchLimit = Math.min(files.length, DEFAULT_MAX_DIFF_FILES);
  const batchSize = 6;
  let collectedDiffChars = 0;

  for (let start = 0; start < fetchLimit && collectedDiffChars < maxFetchBudget; start += batchSize) {
    if (!isCurrent()) return;
    const batch = files.slice(start, Math.min(start + batchSize, fetchLimit));

    const results = await Promise.all(
      batch.map(async (ctx) => {
        const stagedChange = stagedByPath.get(ctx.path);
        const unstagedChange = unstagedByPath.get(ctx.path);
        const parts: { label?: string; diff: GitFileDiff }[] = [];

        if (stagedChange) {
          try {
            const diff = await deps.fetchFileDiff(cwd, repo.relPath, ctx.path, true, false);
            parts.push({ label: unstagedChange ? "[staged]" : undefined, diff });
          } catch {
            // keep file in summary list even if diff read fails
          }
        }
        if (unstagedChange) {
          try {
            const diff = await deps.fetchFileDiff(
              cwd,
              repo.relPath,
              ctx.path,
              false,
              unstagedChange.status === "untracked",
            );
            parts.push({ label: stagedChange ? "[unstaged]" : undefined, diff });
          } catch {
            // keep file in summary list even if diff read fails
          }
        }

        return {
          ctx,
          diffSnippet: parts
            .map(({ label, diff }) => {
              const snippet = formatGitFileDiffSnippet(diff);
              if (!snippet) return "";
              return label ? `${label}\n${snippet}` : snippet;
            })
            .filter(Boolean)
            .join("\n\n"),
          isBinary: parts.some(({ diff }) => diff.isBinary),
          isTruncated: parts.some(({ diff }) => diff.isTruncated),
        };
      }),
    );

    for (const res of results) {
      if (res.diffSnippet) {
        res.ctx.diffSnippet = res.diffSnippet;
        collectedDiffChars += res.diffSnippet.length;
      }
      if (res.isBinary) res.ctx.isBinary = true;
      if (res.isTruncated) res.ctx.isTruncated = true;
    }
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

export function resetCommitGenForTest(): void {
  for (const task of running.values()) task.controller.abort();
  running.clear();
  useCommitGenStore.setState({ drafts: {}, tasks: {}, focusRequests: {} });
}
