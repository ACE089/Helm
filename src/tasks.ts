import type { SideChatThread, TabState } from "./app-store";
import { resolveQueuedItemAttachments, type AttachmentItem } from "./chat/composer-model";
import type { ChatState, Item, UserImage } from "./chat/types";
import { toolSummary } from "./chat/tool-summary";
import { retryLabel } from "./chat/retry";
import { isHarnessId, type HarnessId } from "./harness";
import { msg } from "./locale";
import {
  sanitizeTruncatedDetailsTags,
  stripDetailsTagsForHeadline,
} from "./ui/details-markdown";

export const groups = {
  get pending() {
    return msg("待处理");
  },
  get running() {
    return msg("运行中");
  },
  get error() {
    return msg("异常");
  },
  get unread() {
    return msg("待查看");
  },
  get queued() {
    return msg("待发送");
  },
};
export type Group = keyof typeof groups;
export interface Completion {
  at: number;
  summary: string;
  turnIndex: number;
  prompt?: string;
}
export interface TaskInfo {
  routerQueue?: (string | null)[];
  routerJob?: string;
  scheduleRunId?: string;
  deliveryUncertain?: boolean;
  draft?: string;
  draftImages?: UserImage[];
  queuedImages?: UserImage[][];
  queuedAttachments?: AttachmentItem[][];
  queuedIds?: string[];
  started?: number;
  finished?: number;
  activity?: number;
  pendingSince?: Record<string, number>;
  queuedAt?: number[];
  error?: string;
  failedAt?: number;
  progress?: string;
  completed?: Completion[];
  restored?: boolean;
  paused?: boolean;
}

export function isRestoringSession(tab: TabState): boolean {
  return Boolean(
    (tab.restoring || tab.chat.acp?.replay) &&
    tab.chat.status === "starting" &&
    !tab.sending &&
    !tab.startingPrompt &&
    tab.injectedPrompts.length === 0 &&
    tab.chat.pending.length === 0,
  );
}

export function groupOf(tab: TabState): Group | undefined {
  if (tab.chat.pending.length) return "pending";
  if (
    tab.chat.status === "running" ||
    (tab.chat.status === "starting" && !isRestoringSession(tab)) ||
    tab.startingPrompt ||
    tab.injectedPrompts.length
  )
    return "running";
  if (tab.lastError) return "error";
  if (tab.unread) return "unread";
  if (tab.queuedPrompts.length) return "queued";
}

export function taskTime(tab: TabState, group: Group) {
  const task = tab.task;
  return (
    (group === "pending"
      ? task?.pendingSince?.[tab.chat.pending[0]?.requestId]
      : group === "running"
        ? task?.started
        : group === "error"
          ? task?.failedAt
          : group === "unread"
            ? task?.completed?.at(-1)?.at
            : task?.queuedAt?.[0]) ?? tab.lastActiveAt
  );
}

export function sortTasks(tabs: TabState[], group: Group) {
  const direction = group === "error" || group === "unread" ? -1 : 1;
  return tabs
    .filter((tab) => groupOf(tab) === group)
    .sort((a, b) => direction * (taskTime(a, group) - taskTime(b, group)));
}

export function taskTitle(tab: TabState) {
  return (
    tab.title ||
    tab.chat.items.find((item) => item.kind === "user")?.text.slice(0, 52) ||
    tab.startingPrompt?.slice(0, 52) ||
    "新会话"
  );
}

export function recentSteps(chat: ChatState, cwd: string) {
  const steps: string[] = [];
  let prompt = "",
    reply = "",
    current = "";
  for (let i = chat.items.length - 1; i >= 0; i--) {
    const item = chat.items[i];
    if (item.kind === "user") {
      prompt = item.text;
      break;
    }
    if (item.kind === "turn_end" && i < chat.items.length - 2) break;
    if (item.kind !== "assistant") continue;
    for (let j = item.blocks.length - 1; j >= 0; j--) {
      const block = item.blocks[j];
      if (block.kind === "tool" && steps.length < 8) {
        const target = toolSummary(block, cwd);
        const label = (block.name + " " + target).trim();
        const active = block.status === "running" || block.status === "streaming";
        if (active) {
          switch (block.name) {
            case "Read":
              current ||= target ? msg("正在读取 {target}", { target }) : msg("正在读取");
              break;
            case "Write":
              current ||= target ? msg("正在写入 {target}", { target }) : msg("正在写入");
              break;
            case "Edit":
            case "MultiEdit":
              current ||= target ? msg("正在修改 {target}", { target }) : msg("正在修改");
              break;
            case "Grep":
            case "Glob":
              current ||= target ? msg("正在搜索 {target}", { target }) : msg("正在搜索");
              break;
            case "Bash":
              current ||= target ? msg("正在执行 {target}", { target }) : msg("正在执行");
              break;
            default:
              current ||= msg("正在执行 {label}", { label });
          }
        } else {
          current ||= msg("等待模型响应");
        }
        steps.unshift(
          {
            done: msg("已完成"),
            denied: msg("已拒绝"),
            interrupted: msg("已中断"),
            error: msg("失败"),
            running: msg("执行中"),
            streaming: msg("准备中"),
          }[block.status] +
            " · " +
            label,
        );
      } else if (block.kind === "text" && block.text.trim()) {
        reply ||= block.text.trim();
        current ||= msg("正在生成回复");
      } else if (block.kind === "thinking" && !block.done) current ||= msg("正在思考");
    }
  }
  return {
    steps,
    prompt,
    reply,
    current: chat.interruptRequested ? msg("正在停止") : chat.status === "starting" ? msg("正在启动")
      : chat.retry ? retryLabel(chat.retry) : current || msg("等待模型响应"),
  };
}

export function startTask(tab: TabState, now: number): TaskInfo {
  return {
    ...tab.task,
    routerJob: undefined,
    scheduleRunId: undefined,
    deliveryUncertain: undefined,
    started: now,
    finished: undefined,
    activity: now,
    failedAt: undefined,
    error: undefined,
    progress: undefined,
    paused: false,
  };
}

export function failure(tab: TabState, error: string, now: number): TaskInfo {
  const { steps, reply } = recentSteps(tab.chat, tab.cwd);
  return {
    ...tab.task,
    failedAt: now,
    error,
    paused: true,
    progress: (steps.at(-1) || reply || tab.startingPrompt || "").slice(0, 320),
  };
}

export function summaryHeadline(raw: string, fallback = msg("本轮已完成")): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => stripDetailsTagsForHeadline(line))
    .find((line) => line.length > 0 && !line.startsWith("```") && !/^-{3,}$/.test(line));
  if (!firstLine) return fallback;
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)?/g, "$1")
    .replace(/[*`]|(?<!\w)_|_(?!\w)/g, "")
    .trim();
  return cleaned || fallback;
}

/** Repair markdown truncated mid-link, mid-code-fence, or mid-details-tag so Task Center renders cleanly. */
export function sanitizeTruncatedMarkdown(raw: string): string {
  let text = raw.trimEnd();
  // Convert trailing unclosed `[label](partial-url` into plain label + ellipsis.
  text = text.replace(/\[([^\]\n]+)\]\([^)\n]*$/, "$1…");
  const fenceMatches = text.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    text += "\n```";
  } else {
    text = sanitizeTruncatedDetailsTags(text);
  }
  return text;
}

/** Trim task completion summaries without cutting inside Markdown links or code blocks. */
export function formatTaskSummary(raw: string, maxLen = 4000): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxLen) return trimmed;
  let cut = trimmed.slice(0, maxLen);
  const danglingLink = cut.search(/\[[^\]\n]*(?:\]\([^)\n]*)?$/);
  if (danglingLink > 0) {
    cut = cut.slice(0, danglingLink);
  }
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline >= maxLen * 0.65) {
    cut = cut.slice(0, lastNewline);
  }
  return sanitizeTruncatedMarkdown(cut.trimEnd() + "…");
}

export function trackTask(
  tab: TabState,
  chat: ChatState,
  now: number,
  end: Extract<Item, { kind: "turn_end" }> | null,
  unseen: boolean,
  turnIndex: number,
) {
  let task = tab.task;
  if (chat.items !== tab.chat.items || chat.pending !== tab.chat.pending || chat.retry !== tab.chat.retry) {
    task = { ...task, activity: now };
    if (chat.pending !== tab.chat.pending) {
      task.pendingSince = Object.fromEntries(
        chat.pending.map((r) => [r.requestId, tab.task?.pendingSince?.[r.requestId] ?? now]),
      );
    }
  }
  if (!end) return task;
  if (tab.chat.interruptRequested || end.interrupted) return { ...task, paused: true };
  if (end.isError)
    return failure({ ...tab, chat }, end.text || recentSteps(chat, tab.cwd).reply || msg("本轮执行失败"), now);
  const { prompt, reply } = recentSteps(chat, tab.cwd);
  const summary = formatTaskSummary(end.text || reply || msg("本轮已完成"));
  const result = { at: now, summary, turnIndex, prompt: prompt.slice(0, 320) };
  return {
    ...task,
    finished: now,
    error: undefined,
    failedAt: undefined,
    completed: unseen ? [...(tab.unread ? (task?.completed ?? []) : []), result] : [result],
  };
}

export function taskKey(tab: TabState) {
  return tab.harness + ":" + (tab.chat.sessionId || tab.id);
}

export const TASK_STORAGE = "claude-helm.tasks.v1";

interface SavedSideQueue {
  id: string;
  title: string;
  queuedPrompts: string[];
  queuedIds?: string[];
  queuedAttachments?: AttachmentItem[][];
  queueHold?: "uncertain";
}

interface SavedTask {
  sideQueues?: SavedSideQueue[];
  queueHold?: "uncertain";
  id: string;
  sessionId?: string;
  cwd: string;
  harness: HarnessId;
  title: string;
  queuedPrompts: string[];
  task: TaskInfo;
  lastActiveAt: number;
  updatedAt?: number;
  unread: boolean;
}

function sanitizePersistedAttachments(items: AttachmentItem[] | undefined): AttachmentItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out: AttachmentItem[] = [];
  for (const item of items) {
    if (!item || (item.kind !== "image" && !item.path)) continue;
    out.push({
      id: item.id,
      kind: item.kind,
      index: item.index,
      name: item.name,
      path: item.path,
      ...(item.size !== undefined ? { size: item.size } : {}),
      ...(item.mediaType ? { mediaType: item.mediaType } : {}),
    });
  }
  return out;
}

function isValidPersistedAttachment(value: unknown): value is AttachmentItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<AttachmentItem>;
  return (
    typeof item.id === "string" &&
    typeof item.name === "string" &&
    typeof item.index === "number" &&
    (item.kind === "image"
      ? typeof item.mediaType === "string" && item.mediaType.startsWith("image/")
      : (item.kind === "video" || item.kind === "code" || item.kind === "doc" || item.kind === "file") &&
        typeof item.path === "string" && item.path.length > 0)
  );
}

// A mid-turn message is only confirmed when its echo arrives. On exit it
// goes back before the unsent rows, with automatic delivery suspended.
export function pendingQueueRows(owner: TabState | SideChatThread) {
  const task = "harness" in owner ? owner.task : owner;
  const injected = { queuedImages: owner.injectedImages, queuedAttachments: owner.injectedAttachments };
  return [
    ...(owner.injectedPrompts ?? []).map((prompt, i) => ({
      prompt, id: owner.injectedIds?.[i], at: undefined, op: null,
      attachments: resolveQueuedItemAttachments(injected, i),
    })),
    ...(owner.queuedPrompts ?? []).map((prompt, i) => ({
      prompt, id: task?.queuedIds?.[i],
      at: "harness" in owner ? owner.task?.queuedAt?.[i] : undefined,
      op: "harness" in owner ? owner.task?.routerQueue?.[i] : null,
      attachments: resolveQueuedItemAttachments(task, i),
    })),
  ];
}

function savedQueue(owner: TabState | SideChatThread) {
  const rows = pendingQueueRows(owner)
    .map(row => ({ ...row, attachments: sanitizePersistedAttachments(row.attachments) }))
    .filter(row => row.prompt.trim() || row.attachments.length);
  return {
    rows,
    meta: {
      ...(rows.length && rows.every(row => row.id) ? { queuedIds: rows.map(row => row.id!) } : {}),
      ...(rows.some(row => row.attachments.length) ? { queuedAttachments: rows.map(row => row.attachments) } : {}),
    },
    queuedPrompts: rows.map(row => row.prompt),
    queueHold: owner.injectedPrompts?.length || owner.queueHold === "uncertain" ? "uncertain" as const : undefined,
  };
}

// Persist only queue metadata here. Image bytes are stored separately in IndexedDB.
export function snapshot(tab: TabState, threads?: SideChatThread[]): SavedTask | undefined {
  const group = groupOf(tab);
  const sideQueues = (threads ?? []).flatMap<SavedSideQueue>(thread => {
    if (!thread.queuedPrompts?.length && !thread.injectedPrompts?.length) return [];
    const { meta, queuedPrompts, queueHold } = savedQueue(thread);
    return [{ id: thread.id, title: thread.title, ...meta, queuedPrompts, queueHold }];
  });
  if (!group && !sideQueues.length) return;
  const { id, harness, cwd, unread, lastActiveAt } = tab;
  const { queuedAt, error, failedAt, progress } = tab.task ?? {};
  const { rows, meta, queuedPrompts, queueHold } = savedQueue(tab);
  const task: TaskInfo = {
    ...meta,
    ...(tab.task?.routerQueue ? { routerQueue: rows.map(row => row.op ?? null) } : {}),
    ...(queuedAt ? { queuedAt: rows.map(row => row.at ?? lastActiveAt) } : {}),
    error,
    failedAt,
    progress,
    completed: unread ? tab.task?.completed : undefined,
  };
  if ((group === "running" || group === "pending") && !tab.chat.interruptRequested) {
    task.error = msg("Helm 退出时任务尚未完成，上一轮已中断");
    task.failedAt = tab.task?.started ?? lastActiveAt;
    task.progress = tab.startingPrompt?.slice(0, 320) || recentSteps(tab.chat, tab.cwd).prompt.slice(0, 320);
  }
  if (!task.error && !unread && !queuedPrompts.length && !sideQueues.length) return;
  return {
    id,
    sessionId: tab.chat.sessionId,
    cwd,
    harness,
    title: taskTitle(tab),
    queuedPrompts,
    queueHold,
    ...(sideQueues.length ? { sideQueues } : {}),
    task,
    lastActiveAt,
    ...(tab.updatedAt !== undefined ? { updatedAt: tab.updatedAt } : {}),
    unread,
  };
}

export function readTasks(): SavedTask[] {
  try {
    const data = JSON.parse(localStorage.getItem(TASK_STORAGE) || "[]");
    return data
      .filter(
        (r: SavedTask) =>
          r &&
          typeof r.id === "string" &&
          typeof r.cwd === "string" &&
          isHarnessId(r.harness) &&
          typeof r.title === "string" &&
          (!r.sessionId || typeof r.sessionId === "string") &&
          (r.updatedAt === undefined || typeof r.updatedAt === "number") &&
          r.task &&
          Array.isArray(r.queuedPrompts) &&
          r.queuedPrompts.every((q) => typeof q === "string") &&
          (!r.task.completed || Array.isArray(r.task.completed)),
      )
      .map((r: SavedTask) => {
        const clean = (queue: TaskInfo) => {
          if (!Array.isArray(queue.queuedAttachments)) return undefined;
          const lists = queue.queuedAttachments.map((list) =>
            Array.isArray(list) ? sanitizePersistedAttachments(list.filter(isValidPersistedAttachment)) : []);
          return lists.some((list) => list.length) ? lists : undefined;
        };
        const sideQueues = Array.isArray(r.sideQueues) ? r.sideQueues.filter((side) =>
          side && typeof side.id === "string" && typeof side.title === "string" &&
          Array.isArray(side.queuedPrompts) && side.queuedPrompts.length && side.queuedPrompts.every(q => typeof q === "string"))
          .map((side) => ({
            id: side.id, title: side.title, queuedPrompts: side.queuedPrompts, queuedIds: side.queuedIds,
            queueHold: side.queueHold, queuedAttachments: clean(side),
          })) : [];
        return { ...r, sideQueues, task: { ...r.task, queuedAttachments: clean(r.task) } };
      });
  } catch {
    return [];
  }
}
