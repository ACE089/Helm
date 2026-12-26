import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { CompletedTask } from "../completed-tasks";
import { canRunWorker, rejectsImages, completedReviewTab, useApp, type TabState, type ReviewRevealRequest } from "../app-store";
import { bridge } from "../bridge";
import {
  attachmentDisplayLabel,
  formatQueuedAttachmentSummary,
  imagesToAttachments,
  normalizeAttachments,
  resolveQueuedItemAttachments,
  type AttachmentItem,
  type AttachmentKind,
} from "../chat/composer-model";
import { formatDisplayPath } from "../git/path-format";
import { relativeTime } from "../format";
import { BUILTINS, harnessLabel, hasCapability } from "../harness";
import { msg, uiLanguage } from "../locale";
import type { TurnFile } from "../review/types";
import { groupOf, groups, recentSteps, sanitizeTruncatedMarkdown, summaryHeadline, sortTasks, taskKey, taskTime, taskTitle, type Group } from "../tasks";
import { projectNameOf as projectName, resolveProjectLocation } from "../sidebar-order";
import { resolveSessionKey, useReviewStore } from "../review/store";
import { catalog } from "../router/catalog";
import { configure, useRouter } from "../router/ledger";
import { RouterPanel } from "../router/Panel";
import { findShellCommand, findToolResult, type ShellTask } from "../chat/shell-tasks";
import { StopTaskButton } from "./BackgroundTasks";
import { useTaskOutput } from "./task-output";
import { FileTypeBadge } from "./FileTypeBadge";
import { useImeGuard } from "./ime";
import {
  extractClipboardAttachmentFiles,
  extractClipboardImageFiles,
  readUserImagesFromFiles,
} from "./image-files";
import { Markdown, MarkdownNavigationProvider } from "./Markdown";
import { MediaLightbox, VideoThumbnail, type MediaPreviewItem } from "./MediaPreview";
import {
  QUEUED_EDIT_DRAG_EVENT,
  QUEUED_EDIT_DROP_EVENT,
  attachQueuedFiles,
  buildQueuedMediaPreviewItems,
  clearQueuedEditDragTarget,
} from "./queued-attachments";
import { PermissionDock } from "./PermissionDock";
import { SettingSelect } from "./SettingSelect";
import { ReviewPane } from "./ReviewPane";
import {
  HarnessIcon,
  IconFile,
  IconFolder,
  IconImage,
  IconJumpToSource,
  IconLayers,
  IconArrowLeft,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconMaximize,
  IconMinimize,
  IconPaperclip,
  IconSearch,
  IconRouter,
  IconClock,
  IconTerminal,
  IconVideo,
  IconX,
} from "./Icons";

function AgentIcon({ id }: { id: TabState["harness"] }) {
  return <HarnessIcon id={id} size={14} className="inline-block shrink-0 align-[-2px]" />;
}

const action =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 py-1 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45";
const primary =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-85 disabled:opacity-40";
const field =
  "min-w-0 rounded-lg border border-line-default bg-canvas px-2.5 py-1.5 text-ui outline-none transition-colors focus:border-line-strong";
const colors = {
  pending: "text-warn",
  running: "text-blue",
  error: "text-danger",
  unread: "text-ok",
  queued: "text-muted",
  shell: "text-muted",
  completed: "text-ok",
};
type LabelKey = Group | "shell" | "completed";
type Filter = LabelKey | "all";
function filterLabel(key: LabelKey): string {
  if (key === "shell") return msg("后台命令");
  if (key === "completed") return msg("已完成");
  return groups[key];
}
const keys: Group[] = ["pending", "error", "running", "unread", "queued"];
const defaults = { query: "", agent: "", project: "", filter: "all" as Filter, collapsed: [] as Filter[] };
let memory = { ...defaults, scroll: 0 };
let reviewSeq = 0;

function turnReplyText(tab: TabState | undefined, turnIndex: number, summary: string): string | null {
  if (!tab) return null;
  let currentTurn = -1;
  let matched: string | null = null;
  for (const item of tab.chat.items) {
    if (item.kind === "user" && !item.inlineReply) {
      currentTurn += 1;
      continue;
    }
    if (currentTurn !== turnIndex) continue;
    if (item.kind === "assistant") {
      const text = item.blocks
        .flatMap((b) => (b.kind === "text" && b.text.trim() ? [b.text.trim()] : []))
        .join("\n\n");
      if (text) matched = text;
    }
  }
  if (!matched) return null;
  const prefix = summary.trim().slice(0, 40);
  return prefix && matched.startsWith(prefix) ? matched : null;
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600) || null, Math.floor(seconds / 60) % 60, seconds % 60]
    .filter((n) => n !== null)
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

type Review = { id: string; archived?: TabState; request: ReviewRevealRequest };
type Dialog = { id: string; requestId: string } | { id: string; shell: ShellTask };

export function TaskCenter() {
  const plugins = useApp(s => s.plugins);
  const tabs = useApp((s) => s.tabs);
  const workspace = useApp((s) => s.workspace);
  const sessions = useApp((s) => s.sessions);
  const target = useApp((s) => s.taskTarget);
  const version = useApp((s) => s.cliVersion);
  const [major, minor, patchVersion] =
    version
      ?.match(/\d+\.\d+\.\d+/)?.[0]
      .split(".")
      .map(Number) ?? [];
  // This control protocol is verified for the bundled workstation CLI (2.1.337).
  const supportsCommands =
    !!bridge.shellTask && (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patchVersion >= 337))));
  const [view, setView] = useState(() => (target ? defaults : memory));
  const scroll = useRef<HTMLDivElement>(null);
  const [dialog, setDialog] = useState<Dialog>();
  const [review, setReview] = useState<Review>();
  const [full, setFull] = useState(false);
  const [now, setNow] = useState(Date.now);
  const { leaveTasks, selectTab } = useApp.getState();
  const history = useApp((s) => s.completedTasks);
  const completed = useMemo(() => Object.values(history).sort((a, b) => b.result.at - a.result.at), [history]);
  const liveTabs = useMemo(() => new Map(Object.values(tabs).map((tab) => [taskKey(tab), tab])), [tabs]);
  const summaries = useMemo(() => new Map(sessions.map((s) => [s.harness + ":" + s.id, s])), [sessions]);
  const all = Object.values(tabs).filter((t) => groupOf(t) || t.chat.shellTasks.some((c) => c.backgrounded));
  const resolve = (cwd: string) => resolveProjectLocation(cwd, workspace.worktreeSpaces);
  const project = (tab: { cwd: string }) => resolve(tab.cwd).projectCwd;
  const location = (tab: { cwd: string }) => {
    const { projectCwd, spaceName } = resolve(tab.cwd);
    return [projectName(projectCwd), spaceName].filter(Boolean).join(" / ");
  };
  const selectedProject = resolve(view.project).projectCwd;
  const title = (tab: TabState) => {
    const raw =
      workspace.sessionAliases[resolveSessionKey(tab)] ||
      tab.title ||
      sessions.find((s) => s.id === tab.chat.sessionId && s.harness === tab.harness)?.title ||
      taskTitle(tab);
    return raw === "新会话" ? msg("新会话") : raw;
  };
  const completedTitle = (row: CompletedTask) => {
    const raw =
      workspace.sessionAliases[row.sessionId ?? row.tabId] ||
      liveTabs.get(row.key)?.title ||
      summaries.get(row.key)?.title ||
      row.title;
    return raw === "新会话" ? msg("新会话") : raw;
  };
  const projects = [...new Set([...all.map(project), ...completed.map(project)])];
  if (selectedProject && !projects.includes(selectedProject)) projects.push(selectedProject);
  const names = new Map<string, number>();
  for (const cwd of projects) names.set(projectName(cwd), (names.get(projectName(cwd)) ?? 0) + 1);
  const matches = (tab: TabState | CompletedTask, name: string) =>
    (!view.agent || tab.harness === view.agent) &&
    (!selectedProject || project(tab) === selectedProject) &&
    (!view.query.trim() || [name, location(tab), tab.cwd, "result" in tab ? tab.result.prompt : taskTitle(tab)]
      .some(value => value?.toLowerCase().includes(view.query.trim().toLowerCase())));
  const filtered = all.filter((tab) => matches(tab, title(tab)));
  const results =
    view.agent || selectedProject || view.query.trim()
      ? completed.filter((row) => matches(row, completedTitle(row)))
      : completed;
  const sections = keys.map((key) => ({ key, tabs: sortTasks(filtered, key) }));
  const commands = filtered
    .flatMap((tab) => tab.chat.shellTasks.filter((t) => t.backgrounded).map((shell) => ({ tab, shell })))
    .sort((a, b) => a.shell.startedAt - b.shell.startedAt);
  const counts: [Filter, string, number][] = [
    ["all", msg("全部"), sections.reduce((n, s) => n + s.tabs.length, commands.length)],
    ...sections.map(({ key, tabs }): [Filter, string, number] => [key, filterLabel(key), tabs.length]),
    ["shell", filterLabel("shell"), commands.length],
    ["completed", filterLabel("completed"), results.length],
  ];
  const patch = (change: Partial<typeof defaults>) => {
    setView((v) => ({ ...v, ...change }));
    if (!change.collapsed || change.filter) scroll.current?.scrollTo(0, 0);
  };
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = memory.scroll;
  }, []);
  useLayoutEffect(() => {
    memory = { ...view, scroll: memory.scroll };
  }, [view]);
  useEffect(() => {
    if (view.filter === "completed") return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [view.filter]);
  useEffect(() => {
    if (!target) return;
    setView(defaults);
    setReview(undefined);
    setDialog(undefined);
    const id = Object.values(tabs).find((t) => taskKey(t) === target)?.id;
    useApp.setState({ taskTarget: undefined });
    requestAnimationFrame(() => {
      const row = id && document.getElementById("task-" + id);
      if (row) {
        row.scrollIntoView({ block: "center" });
        row.focus({ preventScroll: true });
      } else useApp.getState().showToast(msg("这项任务已处理或不再可用"), "info");
    });
  }, [target, tabs]);
  const active = dialog && tabs[dialog.id];
  useEffect(() => {
    if (dialog && (!active || ("requestId" in dialog && active.chat.pending[0]?.requestId !== dialog.requestId)))
      setDialog(undefined);
  }, [dialog, active]);
  const reviewing = review && (tabs[review.id] ?? review.archived);
  const openCompleted = (row: CompletedTask) => {
    const tab = liveTabs.get(row.key);
    if (tab) return selectTab(tab.id);
    const summary = summaries.get(row.key);
    if (summary) return void useApp.getState().openSession(summary);
    useApp.getState().showToast(msg("暂时找不到对应会话，仍可查看完成摘要"), "warn");
  };
  const toggle = (key: Filter) =>
    patch({
      collapsed: view.collapsed.includes(key) ? view.collapsed.filter((k) => k !== key) : [...view.collapsed, key],
    });
  const openReview = (tab: TabState, turnKey?: string, filePath?: string) => {
    setReview({
      id: tab.id,
      archived: tabs[tab.id] ? undefined : tab,
      request: {
        seq: ++reviewSeq,
        source: "turn",
        scopeHint: turnKey ? "turn" : "session",
        turnKey,
        ...(filePath ? { filePath } : {}),
      },
    });
    setFull(false);
  };
  const sectionTitle = (key: LabelKey, count: number) => {
    const Chevron = view.collapsed.includes(key) ? IconChevronRight : IconChevronDown;
    return (
      <button
        className="group/sec flex w-full items-center gap-1.5 px-1 pb-2 pt-3.5 text-ui-xs font-medium text-muted transition-colors hover:text-ink"
        aria-expanded={!view.collapsed.includes(key)}
        onClick={() => toggle(key)}
      >
        <span className={`size-1.5 shrink-0 rounded-full bg-current ${colors[key]} ${key === "running" ? "pulse-dot" : ""}`} />
        <span className="font-semibold text-ink">{filterLabel(key)}</span>
        <span className="min-w-[18px] rounded-md bg-active/80 px-1 text-center text-ui-xs tabular-nums text-muted">{count}</span>
        <Chevron size={12} className="ml-0.5 text-subtle transition-colors group-hover/sec:text-muted" />
      </button>
    );
  };
  const empty = !counts.some(
    ([k, , n]) => k !== "all" && n > 0 && ((view.filter === "all" && k !== "completed") || view.filter === k),
  );
  return (
    <div className="@container relative flex min-h-0 flex-1">
      <section className="task-center min-w-0 flex-1">
        <div className="task-layout flex h-full min-h-0 flex-col">
        <div className="task-pane flex min-h-0 min-w-0 flex-1 flex-col bg-desk">
        <header
          data-tauri-drag-region
          className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-canvas px-4"
        >
          <button className={action} onClick={leaveTasks} aria-label={msg("返回")} title={msg("返回会话")}>
            <IconArrowLeft size={16} />
          </button>
          <h1 className="text-[15px] font-semibold tracking-tight text-ink" data-tauri-drag-region>{msg("全局任务")}</h1>
        </header>
        <div className="mx-auto flex min-h-0 w-full max-w-[1040px] flex-1 flex-col px-5">
          <div className="task-filters flex shrink-0 flex-wrap items-center gap-2 pb-2.5 pt-3.5">
            <label className={field + " flex h-8 min-w-[130px] flex-1 items-center gap-2 shadow-[0_1px_2px_rgb(0_0_0/0.025)] focus-within:border-line-strong"}>
              <IconSearch size={14} className="shrink-0 text-subtle" />
              <input
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                type="search"
                value={view.query}
                placeholder={msg("搜索会话或项目")}
                aria-label={msg("搜索任务")}
                className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-subtle"
                onChange={(e) => patch({ query: e.target.value })}
              />
            </label>
            <SettingSelect
              filterLabel={msg("筛选项目")}
              value={selectedProject}
              options={[
                { value: "", label: msg("全部项目"), icon: <IconFolder size={14} className="text-muted" /> },
                ...projects.map((p) => ({
                  value: p,
                  label: names.get(projectName(p)) === 1 ? projectName(p) : p,
                })),
              ]}
              onChange={(project) => patch({ project })}
            />
            <SettingSelect
              filterLabel={msg("筛选 Agent")}
              value={view.agent}
              options={[
                { value: "", label: msg("全部 Agent"), icon: <IconLayers size={14} className="shrink-0 text-muted" /> },
                ...[...BUILTINS, ...plugins.map(p => ({ id: p.id, label: p.name }))].map(({ id, label }) => ({ value: id, label, icon: <AgentIcon id={id} /> })),
              ]}
              onChange={(agent) => patch({ agent })}
            />
          </div>
          <div role="group" aria-label={msg("任务筛选")} className="mb-1 flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line">
            {counts.filter(([key, , n]) => n || key === "all" || key === "completed" || view.filter === key).map(([key, label, n]) => {
              const active = view.filter === key;
              return (
                <button
                  key={key}
                  aria-pressed={active}
                  onClick={() => patch({ filter: key, collapsed: view.collapsed.filter(k => k !== key) })}
                  className={`relative flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 py-2 text-ui-sm transition-colors hover:text-ink focus-visible:outline-offset-[-2px] ${key === "completed" ? "ml-auto" : ""} ${active ? "font-semibold text-ink after:absolute after:inset-x-2.5 after:bottom-0 after:h-[2px] after:rounded-full after:bg-ink" : "font-medium text-muted"}`}
                >
                  {label}
                  <span
                    className={`min-w-[18px] rounded-md px-1 text-center text-ui-xs tabular-nums ${
                      key === "all" || !n || key === "completed"
                        ? active ? "bg-active text-ink" : "bg-active/65 text-muted"
                        : `bg-current/10 ${colors[key]}`
                    }`}
                  >
                    {n}
                  </span>
                </button>
              );
            })}
          </div>
          <div
            ref={scroll}
            onScroll={(e) => {
              memory.scroll = e.currentTarget.scrollTop;
            }}
            className="-mx-1 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pt-1 pb-6"
          >
            {view.filter === "completed" &&
              results.map((row) => {
                const liveTab = liveTabs.get(row.key);
                return (
                  <CompletedRow
                    key={row.key}
                    row={row}
                    liveTab={liveTab}
                    title={completedTitle(row)}
                    location={location(row)}
                    unread={!!liveTab?.unread}
                    open={() => openCompleted(row)}
                    onReview={(turn, filePath) => openReview(liveTab ?? completedReviewTab(row), turn, filePath)}
                  />
                );
              })}
            {sections.map(
              ({ key, tabs: rows }) =>
                rows.length > 0 &&
                (view.filter === "all" || view.filter === key) && (
                  <section key={key} className="mb-1">
                    {view.filter === "all" && sectionTitle(key, rows.length)}
                    {!view.collapsed.includes(key) &&
                      rows.map((tab) => (
                        <TaskRow
                          key={tab.id}
                          tab={tab}
                          group={key}
                          title={title(tab)}
                          location={location(tab)}
                          now={now}
                          onReview={(turn, filePath) => openReview(tab, turn, filePath)}
                          onProcess={() => setDialog({ id: tab.id, requestId: tab.chat.pending[0].requestId })}
                        />
                      ))}
                  </section>
                ),
            )}
            {commands.length > 0 && (view.filter === "all" || view.filter === "shell") && (
              <>
                {view.filter === "all" && sectionTitle("shell", commands.length)}
                {!view.collapsed.includes("shell") &&
                  commands.map(({ shell, tab }) => (
                    <div
                      key={tab.id + ":" + shell.id}
                      className="task-card mb-2 flex flex-wrap items-center gap-2.5 rounded-xl px-3.5 py-3 text-ui"
                    >
                      <IconTerminal size={15} className="shrink-0 text-muted" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <code className="block break-all rounded-md bg-surface/80 px-2 py-1 text-code-sm text-ink">
                          {findShellCommand(tab.chat.items, shell.toolUseId) ||
                            shell.command ||
                            shell.description ||
                            shell.id}
                        </code>
                        <p className="truncate text-ui-xs text-muted">
                          {location(tab)} · {title(tab)} · <AgentIcon id={tab.harness} /> {harnessLabel(tab.harness)}
                        </p>
                      </div>
                      <span className="shrink-0 text-ui-xs tabular-nums text-muted">{duration(now - shell.startedAt)}</span>
                      <div className="-mr-1 flex items-center gap-0.5">
                        {(findToolResult(tab.chat.items, shell.toolUseId) || (supportsCommands && tab.harness === "claude")) && (
                          <button className={action} onClick={() => setDialog({ id: tab.id, shell })}>
                            {msg("日志")}
                          </button>
                        )}
                        {supportsCommands && <StopTaskButton chat={tab.chat} task={shell} tabId={tab.id} label />}
                        <button className={action} onClick={() => selectTab(tab.id)}>
                          {msg("查看会话")}
                        </button>
                      </div>
                    </div>
                  ))}
              </>
            )}
            {empty && (
              <div className="flex h-full min-h-52 flex-col items-center justify-center gap-2.5 text-center">
                <div className="router-emblem mb-1 flex size-12 items-center justify-center rounded-2xl text-muted">
                  {view.filter === "all" && !view.query && !selectedProject && !view.agent ? (
                    <IconCheckCircle size={24} />
                  ) : view.filter === "completed" && !completed.length ? (
                    <IconCheckCircle size={24} />
                  ) : (
                    <IconSearch size={22} />
                  )}
                </div>
                <p className="text-ui font-medium text-ink">
                  {view.filter === "all" && !view.query && !selectedProject && !view.agent
                    ? msg("当前没有需要处理的任务")
                    : view.filter === "completed" && !completed.length
                      ? msg("暂无已完成的任务")
                      : msg("没有匹配的任务")}
                </p>
                {view.filter === "all" && !view.query && !selectedProject && !view.agent && (
                  <p className="text-ui-sm text-muted">{msg("你可以在下方 Router 中查找历史会话或派发新任务")}</p>
                )}
              </div>
            )}
          </div>
        </div>
        </div>
        <RouterPanel />
        </div>
      </section>
      {reviewing && review && (
        <aside
          className={`flex min-h-0 min-w-0 flex-col border-l border-line bg-canvas ${full ? "absolute inset-0 z-10" : "w-[54%] @max-[780px]:absolute @max-[780px]:inset-0 @max-[780px]:z-10 @max-[780px]:w-full"}`}
        >
          <header
            data-tauri-drag-region
            className="flex h-12 shrink-0 items-center gap-1 border-b border-line pl-5 pr-3 text-ui"
          >
            <span className="flex-1 truncate font-medium text-ink">
              <span className="font-normal text-muted">{msg("审查")} · </span>
              {title(reviewing)}
            </span>
            <button className={action} onClick={() => setFull(!full)} aria-label={full ? msg("退出全屏") : msg("全屏")}>
              {full ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
            </button>
            <button className={action} onClick={() => setReview(undefined)} aria-label={msg("关闭 Review")}>
              <IconX size={16} />
            </button>
          </header>
          <ReviewPane
            key={review.id}
            taskReveal={review.request}
            tab={reviewing}
            fullscreen={full}
            onRequestFullscreen={() => setFull(true)}
          />
        </aside>
      )}
      {dialog && active && ("shell" in dialog || active.chat.pending[0]?.requestId === dialog.requestId) && (
        <TaskDialog
          tab={active}
          dialog={dialog}
          title={location(active) + " / " + title(active)}
          close={() => setDialog(undefined)}
        />
      )}
    </div>
  );
}

function AskRouter({ tab }: { tab: TabState }) {
  const enabled = useRouter(s => !!s.prefs.path && !s.busy && !s.titlePreview);
  const bound = useRouter(s => s.expanded && s.prefs.bound?.tabId === tab.id);
  const available = useApp(s => canRunWorker(s, tab.harness));
  if (!enabled || !available) return null;
  return (
    <button
      type="button"
      aria-label={msg("在 Router 中询问此会话")}
      title={msg("在 Router 中询问此会话")}
      className={`inline-flex size-7 items-center justify-center rounded-lg transition-colors hover:bg-hover focus-visible:opacity-100 ${bound ? "text-blue opacity-100" : "text-muted opacity-70 hover:text-ink group-hover/task:opacity-100"}`}
      onClick={() => {
        const target = catalog().find(c => c.ref.tabId === tab.id);
        if (!target) return;
        configure({ bound: target.ref });
        useRouter.setState({ expanded: true, report: undefined });
        requestAnimationFrame(() => document.getElementById("router-message")?.focus());
      }}
    >
      <IconRouter size={16} />
    </button>
  );
}

function TaskRow({
  tab,
  group,
  title,
  location,
  now,
  onReview,
  onProcess,
}: {
  tab: TabState;
  group: Group;
  title: string;
  location: string;
  now: number;
  onReview: (turn?: string, filePath?: string) => void;
  onProcess: () => void;
}) {
  const density = useApp((s) => s.settings.taskDensity);
  const turns = useReviewStore((s) => s.turnsBySession[resolveSessionKey(tab)]);
  const [expanded, setExpanded] = useState<boolean>();
  const bound = useRouter((s) => s.expanded && s.prefs.bound?.tabId === tab.id);
  const [queue, setQueue] = useState(!!tab.task?.draft || !!(tab.task?.draftImages?.length));
  const compact = density === "compact";
  const detailed = density === "detailed";
  const show = expanded ?? detailed;
  const { selectTab, stop, ignoreTaskError, openFileInWorkbench } = useApp.getState();
  const { task, chat } = tab;
  const busy = group === "pending" || group === "running";
  const req = chat.pending[0];
  const rowTime = taskTime(tab, group);
  const elapsed = now - rowTime;
  const lastActivityAt = task?.activity ?? task?.started ?? tab.lastActiveAt;
  const inactive = now - lastActivityAt;
  const { current, steps, reply, prompt } = recentSteps(chat, tab.cwd);
  const results = task?.completed;
  const result = results?.at(-1);
  const turn = turns?.find((t) => t.turnIndex === result?.turnIndex && t.status === "done");
  const files = turn?.files;
  const requestText =
    req &&
    (req.toolName === "AskUserQuestion"
      ? msg("等待回答问题")
      : req.toolName === "ExitPlanMode"
        ? msg("等待计划审批")
        : [req.toolName, req.input.command || req.input.file_path || req.description].filter(Boolean).join(" · "));
  const firstQueuedAttachments = resolveQueuedItemAttachments(tab.task, 0);
  const queuedSummary = formatQueuedAttachmentSummary(firstQueuedAttachments, tab.queuedPrompts[0]);
  const text =
    group === "pending"
      ? requestText
      : group === "running"
        ? task?.retry || current
        : group === "error"
          ? task?.error || msg("运行异常")
          : group === "queued"
            ? queuedSummary
            : result?.summary || reply || msg("本轮已完成");
  const time =
    group === "pending"
      ? msg("等待 {duration}", { duration: duration(elapsed) })
      : group === "running"
        ? duration(elapsed)
        : relativeTime(rowTime, now);
  const editQueue = queue || group === "queued" || (detailed && tab.queuedPrompts.length > 0);
  return (
    <article
      id={"task-" + tab.id}
      tabIndex={-1}
      data-status={group}
      data-bound={bound ? "true" : undefined}
      data-compact={compact ? "true" : undefined}
      className={`task-card group/task relative mb-2 rounded-xl px-4 text-ui focus:outline-none ${compact ? "py-2" : detailed ? "py-4" : "pt-3 pb-2.5"}`}
    >
      <div className="flex items-center gap-2">
        <HarnessIcon id={tab.harness} size={16} />
        <button
          onClick={() => selectTab(tab.id)}
          title={title}
          className="min-w-0 truncate text-left font-medium text-ink hover:underline"
        >
          {title}
        </button>
        <span
          className={`ml-auto flex shrink-0 items-center gap-1 text-ui-xs tabular-nums ${busy ? `font-medium ${colors[group]}` : "text-muted"}`}
          title={group === "running" ? msg("上次活动 · {time}", { time: relativeTime(lastActivityAt, now) }) : undefined}
        >
          {busy && <IconClock size={12} />}{time}
        </span>
      </div>
      <div className="ml-6">
        <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 ${compact ? "mt-0.5" : "mt-1.5"}`}>
          <button
            title={group === "unread" ? summaryHeadline(text) : text}
            className={`flex items-start gap-1 text-left text-ui-sm transition-colors hover:text-ink ${compact ? "min-w-[100px] flex-1" : "min-w-0 basis-full"} ${group === "error" ? "text-danger" : "text-muted"}`}
            onClick={() => setExpanded(!show)}
            aria-expanded={show}
          >
            <IconChevronRight size={12} className={`mt-[3px] transition-transform motion-reduce:transition-none ${show ? "rotate-90" : ""}`} />
            <span className={show && group !== "unread" ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate"}>
              {group === "unread" ? (show ? msg("本轮摘要") : summaryHeadline(text)) : text}
            </span>
          </button>
          {group === "error" && task?.progress && (
            <p className={`min-w-0 basis-full ${compact ? "order-last" : ""} text-ui-xs text-muted ${show ? "break-all" : "truncate"}`} title={task.progress}>
              {msg("中断前 · {progress}", { progress: task.progress })}
            </p>
          )}
          <span className={`flex min-w-0 items-center gap-1.5 text-ui-xs text-muted ${compact ? "order-first max-w-[30%]" : "flex-1"}`} title={location + " · " + harnessLabel(tab.harness)}>
            <IconFolder size={12} className="shrink-0 text-subtle" />
            <span className="truncate">{location}</span>
          </span>
          <div className="-mr-1.5 ml-auto flex flex-wrap items-center justify-end gap-0.5">
          <AskRouter tab={tab} />
          {group === "pending" && (
            <button className={primary + " ml-0.5"} onClick={onProcess}>
              {chat.pending.length > 1 ? msg("处理 ({count})", { count: chat.pending.length }) : msg("处理")}
            </button>
          )}
          {(busy || !!task?.draft || !!(task?.draftImages?.length) || tab.queuedPrompts.length > 0) && group !== "queued" && (
            <button className={action} onClick={() => setQueue(!queue)}>
              {queue ? msg("收起") : busy ? msg("追加消息") : msg("查看队列")}
            </button>
          )}
          {busy && (
            <button
              className={action + " hover:text-danger"}
              disabled={chat.interruptRequested}
              onClick={() => void stop(tab.id)}
            >
              {msg("停止")}
            </button>
          )}
          {!busy && (
            <button className={action} onClick={() => selectTab(tab.id)}>
              {msg("查看会话")}
            </button>
          )}
          {group === "error" && (
            <button className={action} onClick={() => ignoreTaskError(tab.id)}>
              {msg("忽略")}
            </button>
          )}
          {group === "unread" && (
            <button className={action} onClick={() => onReview(turn?.key)}>
              {msg("审查")}
            </button>
          )}
          </div>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 text-ui-xs text-muted empty:hidden">
          {group === "pending" && <span>{msg("已运行 {duration}", { duration: duration(now - taskTime(tab, "running")) })}</span>}
          {group === "running" && inactive >= 600000 && (
            <span className="text-warn">{msg("已有 {minutes} 分钟无新活动", { minutes: Math.floor(inactive / 60000) })}</span>
          )}
          {tab.queuedPrompts.length > 0 && (
            <button className="hover:text-ink hover:underline" onClick={() => setQueue(true)}>{msg("排队 {count} 条", { count: tab.queuedPrompts.length })}</button>
          )}
          {group === "unread" && results && results.length > 1 && <span>{msg("{count} 轮未读", { count: results.length })}</span>}
          {group === "unread" && <ChangeStats files={files} />}
        </div>
        {show && (
          <div className="mt-2.5 w-full space-y-2 break-words border-l-2 border-line pl-3 text-ui-sm text-muted empty:hidden">
            {group === "unread" && (
              <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-ui [&_.prose-chat]:leading-[1.6]">
                <MarkdownNavigationProvider
                  value={{ tabId: tab.id, cwd: tab.cwd, sessionId: tab.chat.sessionId }}
                >
                  <Markdown text={sanitizeTruncatedMarkdown(text)} />
                </MarkdownNavigationProvider>
              </div>
            )}
            {prompt && <p className="line-clamp-3">{prompt}</p>}
            {steps.map((step, i) => (
              <p key={i}>{step}</p>
            ))}
            {group === "unread" &&
              results
                ?.slice(0, -1)
                .reverse()
                .map((r, i) => (
                  <div key={i} className="space-y-1">
                    <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-ui-sm [&_.prose-chat]:leading-[1.55]">
                      <MarkdownNavigationProvider
                        value={{ tabId: tab.id, cwd: tab.cwd, sessionId: tab.chat.sessionId }}
                      >
                        <Markdown text={sanitizeTruncatedMarkdown(r.summary)} />
                      </MarkdownNavigationProvider>
                    </div>
                    <button
                      className={action}
                      onClick={() => onReview(turns?.find((t) => t.turnIndex === r.turnIndex)?.key)}
                    >
                      {msg("审查")}
                    </button>
                  </div>
                ))}
            <TaskFileList
              files={files}
              onOpenReviewFile={(filePath) => onReview(turn?.key, filePath)}
              onJumpToFile={(filePath) =>
                void openFileInWorkbench(filePath, {
                  tabId: tab.id,
                  cwd: tab.cwd,
                  sessionId: tab.chat.sessionId,
                  knownRelative: true,
                })
              }
            />
          </div>
        )}
        {editQueue && <Queue tab={tab} busy={busy} append={queue} />}
      </div>
    </article>
  );
}

function QueueAttachmentKindIcon({ kind, size = 13 }: { kind: AttachmentKind; size?: number }) {
  if (kind === "image") return <IconImage size={size} />;
  if (kind === "video") return <IconVideo size={size} />;
  return <IconFile size={size} />;
}

function QueueAttachmentStrip({
  attachments,
  onPreview,
  onRemove,
}: {
  attachments: AttachmentItem[];
  onPreview: (items: MediaPreviewItem[], index: number) => void;
  onRemove?: (id: string) => void;
}) {
  if (attachments.length === 0) return null;
  const mediaItems = buildQueuedMediaPreviewItems(attachments);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {attachments.map((att) => {
        const canPreviewImage = att.kind === "image" && Boolean(att.data && att.mediaType);
        if (canPreviewImage) {
          const mediaIdx = mediaItems.findIndex((item) => item.id === att.id);
          return (
            <div key={att.id} className="group relative">
              <img
                src={`data:${att.mediaType};base64,${att.data}`}
                alt={attachmentDisplayLabel(att)}
                title={msg("双击查看大图")}
                onDoubleClick={() => {
                  if (mediaIdx >= 0) onPreview(mediaItems, mediaIdx);
                }}
                className="h-12 w-12 cursor-zoom-in rounded-lg border border-line bg-canvas object-cover transition-opacity hover:opacity-90"
              />
              {onRemove && (
                <button
                  type="button"
                  aria-label={msg("移除图片")}
                  title={msg("移除图片")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onRemove(att.id)}
                  className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={10} />
                </button>
              )}
            </div>
          );
        }
        if (att.kind === "video") {
          const mediaIdx = mediaItems.findIndex((item) => item.id === att.id);
          const label = attachmentDisplayLabel(att);
          return (
            <div key={att.id} className="group relative">
              <VideoThumbnail
                src={att.previewUrl}
                path={att.path}
                alt={label}
                playIconSize={15}
                onDoubleClick={() => {
                  if (mediaIdx >= 0) onPreview(mediaItems, mediaIdx);
                }}
                title={
                  att.name && att.name !== label
                    ? msg("{label} · {name}（双击预览）", { label, name: att.name })
                    : msg("{label}（双击预览）", { label })
                }
                className="h-12 w-12 cursor-zoom-in rounded-lg border border-line"
              />
              {onRemove && (
                <button
                  type="button"
                  aria-label={msg("移除附件")}
                  title={msg("移除附件")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onRemove(att.id)}
                  className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={10} />
                </button>
              )}
            </div>
          );
        }
        return (
          <div
            key={att.id}
            title={att.path ?? att.name}
            className="inline-flex max-w-[220px] min-w-0 items-center gap-1.5 rounded-md border border-line bg-canvas px-2 py-1 text-ui-xs text-muted"
          >
            <QueueAttachmentKindIcon kind={att.kind} size={13} />
            <span className="min-w-0 truncate text-ink/90">{att.name}</span>
            {onRemove && (
              <button
                type="button"
                aria-label={msg("移除附件")}
                title={msg("移除附件")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onRemove(att.id)}
                className="-mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconX size={10} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Queue({ tab, busy, append }: { tab: TabState; busy: boolean; append: boolean }) {
  const {
    enqueuePrompt,
    updateQueuedPrompt,
    removeQueuedPrompt,
    continueQueue,
    setTaskDraft,
    setTaskDraftImages,
    addTaskDraftImages,
    removeTaskDraftImage,
    addTaskImagePaths,
    showToast,
  } = useApp.getState();
  const { onCompositionStart, onCompositionEnd, isImeEvent } = useImeGuard();
  const draft = tab.task?.draft ?? "";
  const draftImages = tab.task?.draftImages ?? [];
  const supportsImages = !rejectsImages(tab);
  const supportsFiles = hasCapability(tab.harness, "chat.files");
  const supportsEditUploads = supportsImages || supportsFiles;
  const editUploadLabel = supportsFiles && supportsImages
    ? msg("上传文件或图片")
    : supportsFiles
      ? msg("上传文件")
      : supportsImages
        ? msg("上传图片")
        : msg("此运行环境不支持附件");
  const setDraft = (text: string) => setTaskDraft(tab.id, text);
  const [editing, setEditing] = useState<{
    index: number;
    original: string;
    value: string;
    attachments: AttachmentItem[];
    token: number;
  }>();
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [editDragOver, setEditDragOver] = useState(false);
  const [preview, setPreview] = useState<{ items: MediaPreviewItem[]; index: number } | null>(null);
  const dragDepthRef = useRef(0);
  const editDragDepthRef = useRef(0);
  const editTokenRef = useRef(0);
  const editDropRef = useRef<HTMLDivElement>(null);
  const editAreaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editFileInputRef = useRef<HTMLInputElement>(null);
  const attachEditFilesRef = useRef<(files: Iterable<string | File>) => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!editing || tab.queuedPrompts[editing.index] === editing.original) return;
    const shifted =
      editing.index > 0 && tab.queuedPrompts[editing.index - 1] === editing.original
        ? editing.index - 1
        : tab.queuedPrompts.indexOf(editing.original);
    if (shifted < 0) {
      editTokenRef.current += 1;
      setEditing(undefined);
      setEditDragOver(false);
    } else {
      setEditing({ ...editing, index: shifted });
    }
  }, [tab.queuedPrompts, editing]);

  const attachDraftFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (!supportsImages) {
      showToast(msg("此运行环境不支持图片"), "warn");
      return;
    }
    const nativePaths: string[] = [];
    const browserFiles: File[] = [];
    for (const file of files) {
      const path = (file as File & { path?: string }).path;
      if (path) nativePaths.push(path);
      else browserFiles.push(file);
    }
    if (nativePaths.length > 0) {
      await addTaskImagePaths(tab.id, nativePaths);
    }
    if (browserFiles.length > 0) {
      const images = await readUserImagesFromFiles(browserFiles);
      if (images.length === 0) {
        showToast(msg("追加消息仅支持添加图片文件"), "warn");
        return;
      }
      addTaskDraftImages(tab.id, images);
    }
  };

  const attachEditFiles = async (files: Iterable<string | File>) => {
    const token = editing?.token;
    if (!token) return;
    await attachQueuedFiles({
      files,
      supportsImages,
      supportsFiles,
      onAdd: (items) => {
        if (editTokenRef.current !== token) return;
        setEditing((prev) =>
          prev && prev.token === token
            ? { ...prev, attachments: normalizeAttachments(prev.attachments, items) }
            : prev,
        );
      },
      onToast: showToast,
    });
  };
  attachEditFilesRef.current = attachEditFiles;

  const isEditingAny = Boolean(editing);
  useEffect(() => {
    if (!isEditingAny) {
      editDragDepthRef.current = 0;
      setEditDragOver(false);
      return;
    }
    const el = editDropRef.current;
    if (!el) return;
    const onNativeDrop = (event: Event) => {
      const paths = (event as CustomEvent<{ paths?: string[] }>).detail?.paths;
      editDragDepthRef.current = 0;
      setEditDragOver(false);
      if (paths?.length) {
        void attachEditFilesRef.current(paths);
      }
    };
    const onNativeDrag = (event: Event) => {
      const dragging = Boolean((event as CustomEvent<{ dragging?: boolean }>).detail?.dragging);
      setEditDragOver(dragging);
    };
    el.addEventListener(QUEUED_EDIT_DROP_EVENT, onNativeDrop);
    el.addEventListener(QUEUED_EDIT_DRAG_EVENT, onNativeDrag);
    return () => {
      el.removeEventListener(QUEUED_EDIT_DROP_EVENT, onNativeDrop);
      el.removeEventListener(QUEUED_EDIT_DRAG_EVENT, onNativeDrag);
      clearQueuedEditDragTarget(el);
    };
  }, [isEditingAny, editing?.index]);

  const handlePasteDraft = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = extractClipboardImageFiles(event.clipboardData);
    if (imageFiles.length === 0) return;
    event.preventDefault();
    void attachDraftFiles(imageFiles);
  };

  const handlePasteEdit = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardAttachmentFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void attachEditFiles(files);
  };

  const handlePickEditFiles = async () => {
    if (!supportsEditUploads || !editing) {
      if (!supportsEditUploads) showToast(msg("此运行环境不支持附件"), "warn");
      return;
    }
    if (!("__TAURI_INTERNALS__" in window)) {
      editFileInputRef.current?.click();
      return;
    }
    try {
      const paths = await bridge.pickFiles();
      if (paths.length > 0) {
        await attachEditFiles(paths);
      }
    } catch (error: unknown) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error);
      showToast(msg("无法添加附件：{message}", { message }), "error");
    } finally {
      editAreaRef.current?.focus();
    }
  };

  const handlePickImages = async () => {
    if (!supportsImages) {
      showToast(msg("此运行环境不支持图片"), "warn");
      return;
    }
    try {
      const paths = await bridge.pickFiles();
      if (paths.length > 0) {
        await addTaskImagePaths(tab.id, paths);
        return;
      }
    } catch {
      // fall through in browser preview
    }
    if (!("__TAURI_INTERNALS__" in window)) {
      fileInputRef.current?.click();
    }
  };

  const submitDraft = () => {
    if (!draft.trim() && draftImages.length === 0) return;
    enqueuePrompt(draft, tab.id, draftImages);
    setDraft("");
    setTaskDraftImages(tab.id, []);
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    if ((event.target as Element | null)?.closest("[data-queued-edit-drop]")) {
      setDragOver(false);
      return;
    }
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    if ((event.target as Element | null)?.closest("[data-queued-edit-drop]")) {
      if (dragOver) setDragOver(false);
      return;
    }
    event.preventDefault();
    if (!dragOver) setDragOver(true);
  };
  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    if ((event.target as Element | null)?.closest("[data-queued-edit-drop]")) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setDragOver(false);
    if ((event.target as Element | null)?.closest("[data-queued-edit-drop]")) return;
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    void attachDraftFiles(event.dataTransfer.files);
  };

  const onEditDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    editDragDepthRef.current += 1;
    setEditDragOver(true);
  };
  const onEditDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    if (!editDragOver) setEditDragOver(true);
  };
  const onEditDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    editDragDepthRef.current = Math.max(0, editDragDepthRef.current - 1);
    if (editDragDepthRef.current === 0) setEditDragOver(false);
  };
  const onEditDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.files?.length && !event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    editDragDepthRef.current = 0;
    setEditDragOver(false);
    if (event.dataTransfer?.files?.length) {
      void attachEditFiles(event.dataTransfer.files);
    }
  };

  return (
    <div
      data-task-queue-drop={tab.id}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={`mt-2.5 w-full space-y-2 rounded-xl border border-line bg-surface/75 p-2.5 transition-colors ${
        dragOver ? "ring-1 ring-blue bg-blue-soft/30" : ""
      }`}
    >
      <input
        ref={editFileInputRef}
        type="file"
        accept={supportsFiles ? undefined : "image/*"}
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) void attachEditFiles(e.target.files);
          e.target.value = "";
          editAreaRef.current?.focus();
        }}
      />
      {tab.queuedPrompts.map((prompt, i) => {
        const itemAttachments = resolveQueuedItemAttachments(tab.task, i);
        const isEditing = editing?.index === i && editing.original === prompt;
        const displayedAttachments = isEditing ? editing.attachments : itemAttachments;
        return (
          <div
            key={i}
            ref={isEditing ? editDropRef : undefined}
            data-queued-edit-drop={isEditing ? tab.id : undefined}
            onDragEnter={isEditing ? onEditDragEnter : undefined}
            onDragOver={isEditing ? onEditDragOver : undefined}
            onDragLeave={isEditing ? onEditDragLeave : undefined}
            onDrop={isEditing ? onEditDrop : undefined}
            className={`space-y-1.5 rounded-lg transition-colors ${
              isEditing && editDragOver ? "p-1.5 ring-1 ring-blue bg-blue-soft/30" : ""
            }`}
          >
            <div className="flex items-center gap-1">
              <span className="mr-1 text-xs text-muted">{i + 1}.</span>
              {isEditing ? (
                <>
                  <textarea
                    ref={editAreaRef}
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    aria-label={msg("编辑排队消息")}
                    className={field + " flex-1"}
                    value={editing.value}
                    onPaste={handlePasteEdit}
                    onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                  />
                  <button
                    type="button"
                    disabled={!supportsEditUploads}
                    title={editUploadLabel}
                    aria-label={editUploadLabel}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void handlePickEditFiles()}
                    className={action + " h-[30px] w-[30px] !p-0"}
                  >
                    <IconPaperclip size={14} />
                  </button>
                  <button
                    className={action}
                    onClick={() => {
                      editTokenRef.current += 1;
                      setEditing(undefined);
                      setEditDragOver(false);
                    }}
                  >
                    {msg("取消")}
                  </button>
                  <button
                    className={action}
                    disabled={!editing.value.trim() && editing.attachments.length === 0}
                    onClick={() => {
                      editTokenRef.current += 1;
                      updateQueuedPrompt(i, editing.value, tab.id, undefined, editing.attachments);
                      setEditing(undefined);
                      setEditDragOver(false);
                    }}
                  >
                    {msg("保存")}
                  </button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                    {prompt || formatQueuedAttachmentSummary(itemAttachments)}
                  </span>
                  <button
                    className={action}
                    onClick={() => {
                      editTokenRef.current += 1;
                      setEditing({
                        index: i,
                        original: prompt,
                        value: prompt,
                        attachments: itemAttachments.slice(),
                        token: editTokenRef.current,
                      });
                    }}
                  >
                    {msg("编辑")}
                  </button>
                  <button
                    className={action}
                    onClick={() => {
                      removeQueuedPrompt(i, tab.id);
                      editTokenRef.current += 1;
                      setEditing(undefined);
                      setEditDragOver(false);
                    }}
                  >
                    {msg("删除")}
                  </button>
                </>
              )}
            </div>
            {displayedAttachments.length > 0 && (
              <div className="ml-4">
                <QueueAttachmentStrip
                  attachments={displayedAttachments}
                  onPreview={(items, idx) => setPreview({ items, index: idx })}
                  onRemove={
                    isEditing
                      ? (id) =>
                          setEditing((prev) =>
                            prev
                              ? { ...prev, attachments: prev.attachments.filter((att) => att.id !== id) }
                              : prev,
                          )
                      : undefined
                  }
                />
              </div>
            )}
          </div>
        );
      })}
      {(busy || !!draft || draftImages.length > 0) && append && (
        <div className="space-y-2">
          <QueueAttachmentStrip
            attachments={imagesToAttachments(draftImages)}
            onPreview={(items, idx) => setPreview({ items, index: idx })}
            onRemove={(id) => removeTaskDraftImage(tab.id, id)}
          />
          <div className="flex items-end gap-2">
            <textarea
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label={msg("追加消息")}
              placeholder={supportsImages ? msg("输入后续指令，支持粘贴、拖拽或添加图片…") : msg("输入后续指令…")}
              className={field + " flex-1"}
              value={draft}
              onPaste={handlePasteDraft}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onKeyDown={(e) => {
                if (isImeEvent(e)) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitDraft();
                }
              }}
              onChange={(e) => setDraft(e.target.value)}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) void attachDraftFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              disabled={!supportsImages}
              title={supportsImages ? msg("添加图片") : msg("此运行环境不支持图片")}
              aria-label={msg("添加图片")}
              onClick={() => void handlePickImages()}
              className={action + " h-[34px] w-[34px] !p-0"}
            >
              <IconImage size={15} />
            </button>
            <button
              className={primary}
              disabled={!draft.trim() && draftImages.length === 0}
              onClick={submitDraft}
            >
              {msg("加入排队")}
            </button>
          </div>
        </div>
      )}
      {!busy && tab.queuedPrompts.length > 0 && (
        <div className="text-right">
          <button
            disabled={sending || !!editing}
            className={primary}
            onClick={() => {
              setSending(true);
              void continueQueue(tab.id).finally(() => setSending(false));
            }}
          >
            {msg("继续执行")}
          </button>
        </div>
      )}
      {preview && (
        <MediaLightbox
          items={preview.items}
          index={preview.index}
          cwd={tab.cwd}
          onChangeIndex={(index) => setPreview((prev) => (prev ? { ...prev, index } : null))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

function CommandLog({ tab, shell }: { tab: TabState; shell: ShellTask }) {
  const running = tab.chat.shellTasks.some((t) => t.id === shell.id);
  const output = useTaskOutput(tab.id, tab.chat, shell, running);
  return (
    <pre className="select-text whitespace-pre-wrap break-all">
      {output.truncated && "…\n"}{output.text || (output.loading ? msg("正在读取…") : msg("暂无输出"))}
    </pre>
  );
}

function TaskDialog({
  tab,
  title,
  dialog,
  close,
}: {
  tab: TabState;
  title: string;
  dialog: Dialog;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const { steps, reply, prompt } = recentSteps(tab.chat, tab.cwd);
  return (
    <dialog
      ref={ref}
      onCancel={close}
      aria-label={title}
      className="popover-panel m-auto max-h-[85vh] w-[min(640px,90vw)] overflow-auto rounded-2xl bg-surface-elevated p-5 text-ui text-ink backdrop:bg-black/25 backdrop:backdrop-blur-[2px]"
    >
      <header className="mb-3 flex items-center gap-3">
        <span className="flex-1 break-all font-medium">
          <AgentIcon id={tab.harness} /> {harnessLabel(tab.harness)} · {title}
        </span>
        <button className={action} onClick={close} aria-label={msg("关闭")}>
          <IconX size={16} />
        </button>
      </header>
      {"shell" in dialog ? (
        <CommandLog tab={tab} shell={dialog.shell} />
      ) : (
        <>
          <details className="mb-4 space-y-2 whitespace-pre-wrap break-words text-muted">
            <summary className="cursor-pointer">{msg("查看上下文")}</summary>
            {prompt && <p>{msg("你 · {prompt}", { prompt })}</p>}
            {reply && (
              <p>
                {harnessLabel(tab.harness)} · {reply}
              </p>
            )}
            {steps.map((step, i) => (
              <p key={i}>{step}</p>
            ))}
          </details>
          <PermissionDock tab={tab} task />
        </>
      )}
    </dialog>
  );
}

function ChangeStats({ files }: { files?: import("../review/types").TurnFile[] }) {
  if (!files?.length) return null;
  return (
    <span>
      {msg("{count} 个文件", { count: files.length })}
      {files.every((f) => f.additions !== null && f.deletions !== null) && (
        <>
          {" "}
          <span className="text-ok">+{files.reduce((n, f) => n + f.additions!, 0)}</span>{" "}
          <span className="text-danger">−{files.reduce((n, f) => n + f.deletions!, 0)}</span>
        </>
      )}
    </span>
  );
}

function TaskFileList({
  files,
  onOpenReviewFile,
  onJumpToFile,
}: {
  files?: TurnFile[];
  onOpenReviewFile: (workspaceRelPath: string) => void;
  onJumpToFile: (workspaceRelPath: string) => void;
}) {
  if (!files?.length) return null;
  return (
    <div className="helm-card mt-1.5 divide-y divide-line/50 overflow-hidden bg-surface/45">
      {files.map((f) => {
        const path = f.workspaceRelPath || f.path;
        const formatted = formatDisplayPath(path);
        return (
          <div
            key={path}
            className="group flex items-center gap-1 px-2 py-1 transition-colors hover:bg-hover"
          >
            <button
              type="button"
              onClick={() => onOpenReviewFile(path)}
              title={msg("在 Review 中查看 {path}", { path })}
              className="flex min-w-0 flex-1 items-center gap-2 text-left text-ui-sm"
            >
              <FileTypeBadge fileName={formatted.fileName} />
              <span className="shrink-0 font-medium text-ink">{formatted.fileName}</span>
              {f.status === "added" && (
                <span className="shrink-0 text-code-sm font-semibold text-ok">A</span>
              )}
              {f.status === "deleted" && (
                <span className="shrink-0 text-code-sm font-semibold text-danger">D</span>
              )}
              {f.status === "renamed" && (
                <span className="shrink-0 text-code-sm font-semibold text-warn">R</span>
              )}
              <span className="min-w-0 flex-1 truncate text-ui-sm text-muted">
                {formatted.compactDir || path}
              </span>
              {f.isBinary ? (
                <span className="shrink-0 text-code-sm text-subtle">{msg("二进制")}</span>
              ) : (
                (f.additions !== null || f.deletions !== null) && (
                  <span className="shrink-0 text-code-sm tabular-nums">
                    {f.additions !== null && <span className="text-ok">+{f.additions}</span>}
                    {f.additions !== null && f.deletions !== null && " "}
                    {f.deletions !== null && <span className="text-danger">−{f.deletions}</span>}
                  </span>
                )
              )}
            </button>
            {f.status !== "deleted" && (
              <button
                type="button"
                onClick={() => onJumpToFile(path)}
                title={msg("跳转到源文件 {path}", { path })}
                aria-label={msg("跳转到 {name}", { name: formatted.fileName })}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-active hover:text-ink"
              >
                <IconJumpToSource size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function CompletedRow({
  row,
  liveTab,
  title,
  location,
  unread,
  open,
  onReview,
}: {
  row: CompletedTask;
  liveTab?: TabState;
  title: string;
  location: string;
  unread: boolean;
  open: () => void;
  onReview: (turn?: string, filePath?: string) => void;
}) {
  const density = useApp((s) => s.settings.taskDensity);
  const { openFileInWorkbench } = useApp.getState();
  const [expanded, setExpanded] = useState<boolean>();
  const show = expanded ?? density === "detailed";
  const compact = density === "compact";
  const sessionKey = liveTab ? resolveSessionKey(liveTab) : (row.sessionId ?? row.tabId);
  const turn = useReviewStore((s) =>
    s.turnsBySession[sessionKey]?.find(
      (t) => t.turnIndex === row.result.turnIndex && t.status === "done",
    ),
  );
  const summaryText =
    turnReplyText(liveTab, row.result.turnIndex, row.result.summary) ??
    sanitizeTruncatedMarkdown(row.result.summary);
  const headline = summaryHeadline(summaryText);
  const date = new Date(row.result.at);
  const meta = (
    <>
      {location} · <AgentIcon id={row.harness} /> {harnessLabel(row.harness)}
    </>
  );
  return (
    <article
      className={`task-card mb-2 rounded-xl px-4 text-ui ${compact ? "py-2" : density === "detailed" ? "py-4" : "py-3"}`}
    >
      <div className="flex items-center gap-2">
        <IconCheckCircle size={14} className="shrink-0 text-ok" />
        <button
          onClick={open}
          className="min-w-0 truncate text-left font-medium text-ink hover:underline"
          title={title}
        >
          {title}
        </button>
        {unread && <span className="shrink-0 rounded-md bg-blue-soft px-1.5 py-0.5 text-ui-xs font-medium text-blue">{msg("未读")}</span>}
        {compact && <span className="truncate text-ui-xs text-muted">{meta}</span>}
        <time className="ml-auto shrink-0 text-ui-xs tabular-nums text-muted" title={date.toLocaleString(uiLanguage())}>
          {date.toLocaleString(uiLanguage(), {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </time>
      </div>
      <div className="ml-[22px]">
        {!compact && (
          <div className="mt-1 truncate text-ui-xs text-muted" title={row.cwd}>
            {meta}
          </div>
        )}
        <div className="mt-1 flex items-center gap-1">
          <button
            className="flex min-w-0 flex-1 items-start gap-1 py-1 text-left transition-colors hover:text-ink"
            onClick={() => setExpanded(!show)}
            aria-expanded={show}
            title={headline}
          >
            <IconChevronRight size={12} className={`mt-[3px] shrink-0 text-subtle transition-transform motion-reduce:transition-none ${show ? "rotate-90" : ""}`} />
            <span className="line-clamp-1 break-all text-ui-sm text-ink/85">
              {show ? msg("完成摘要") : headline}
            </span>
          </button>
          <div className="-mr-1.5 flex shrink-0 items-center gap-0.5">
            <button className={action} onClick={open}>
              {msg("查看会话")}
            </button>
            <button className={action} onClick={() => onReview(turn?.key)}>
              {msg("审查")}
            </button>
          </div>
        </div>
        <div className="text-ui-xs text-muted empty:hidden">
          <ChangeStats files={turn?.files} />
        </div>
        {show && (
          <div className="mt-2 space-y-2 border-l-2 border-line pl-3">
            <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-ui [&_.prose-chat]:leading-[1.6]">
              <MarkdownNavigationProvider
                value={{
                  tabId: liveTab?.id ?? row.tabId,
                  cwd: row.cwd,
                  sessionId: row.sessionId,
                }}
              >
                <Markdown text={summaryText} />
              </MarkdownNavigationProvider>
            </div>
            {row.result.prompt && (
              <p className="whitespace-pre-wrap break-words text-xs text-muted">{row.result.prompt}</p>
            )}
            <TaskFileList
              files={turn?.files}
              onOpenReviewFile={(filePath) => onReview(turn?.key, filePath)}
              onJumpToFile={(filePath) =>
                void openFileInWorkbench(filePath, {
                  tabId: liveTab?.id ?? row.tabId,
                  cwd: row.cwd,
                  sessionId: row.sessionId,
                  knownRelative: true,
                })
              }
            />
          </div>
        )}
      </div>
    </article>
  );
}
