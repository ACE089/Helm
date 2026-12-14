import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { CompletedTask } from "../completed-tasks";
import { completedReviewTab, useApp, type TabState, type ReviewRevealRequest } from "../app-store";
import { bridge } from "../bridge";
import type { UserImage } from "../chat/types";
import { formatDisplayPath } from "../git/path-format";
import { relativeTime } from "../format";
import { HARNESSES, harnessLabel, isAcp } from "../harness";
import type { TurnFile } from "../review/types";
import { groupOf, groups, recentSteps, sanitizeTruncatedMarkdown, sortTasks, taskKey, taskTime, taskTitle, type Group } from "../tasks";
import { resolveSessionKey, useReviewStore } from "../review/store";
import { RouterPanel } from "../router/Panel";
import { findShellCommand, type ShellTask } from "../chat/shell-tasks";
import { FileTypeBadge } from "./FileTypeBadge";
import { useImeGuard } from "./ime";
import { extractClipboardImageFiles, readUserImagesFromFiles } from "./image-files";
import { Markdown, MarkdownNavigationProvider } from "./Markdown";
import { UserImageLightbox } from "./MessageList";
import { PermissionDock } from "./PermissionDock";
import { SettingSelect } from "./SettingSelect";
import { ReviewPane } from "./ReviewPane";
import {
  IconHarnessClaude,
  IconHarnessAntigravity,
  IconHarnessCodex,
  IconImage,
  IconJumpToSource,
  IconLayers,
  IconArrowLeft,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconMaximize,
  IconMinimize,
  IconSearch,
  IconSidebar,
  IconTerminal,
  IconX,
} from "./Icons";

function AgentIcon({ id }: { id: TabState["harness"] }) {
  const Icon = { claude: IconHarnessClaude, codex: IconHarnessCodex, antigravity: IconHarnessAntigravity }[id];
  return <Icon size={14} className="inline-block shrink-0 align-[-2px]" />;
}

const action =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 py-1 text-[12.5px] font-medium text-muted hover:bg-hover hover:text-ink disabled:opacity-50";
const primary =
  "shrink-0 rounded-lg bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-ink hover:opacity-85 disabled:opacity-40";
const field =
  "min-w-0 rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-[13px] outline-none focus:border-line-strong";
const colors = {
  pending: "text-warn",
  running: "text-blue",
  error: "text-danger",
  unread: "text-ok",
  queued: "text-muted",
  shell: "text-muted",
  completed: "text-ok",
};
const labels = { ...groups, shell: "后台命令", completed: "已完成" };
type Filter = keyof typeof labels | "all";
const keys = Object.keys(groups) as Group[];
const defaults = { query: "", agent: "", project: "", filter: "all" as Filter, collapsed: [] as Filter[] };
let memory = { ...defaults, scroll: 0 };
let reviewSeq = 0;

function summaryHeadline(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("```"));
  if (!firstLine) return "本轮已完成";
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)?/g, "$1")
    .replace(/[*_`]/g, "")
    .trim();
  return cleaned || "本轮已完成";
}

function turnReplyText(tab: TabState | undefined, turnIndex: number, summary: string): string | null {
  if (!tab) return null;
  let currentTurn = -1;
  let matched: string | null = null;
  for (const item of tab.chat.items) {
    if (item.kind === "user" && !item.codexInlineReply) {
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
  const { leaveTasks, toggleSidebarCollapsed, selectTab } = useApp.getState();
  const history = useApp((s) => s.completedTasks);
  const completed = useMemo(() => Object.values(history).sort((a, b) => b.result.at - a.result.at), [history]);
  const liveTabs = useMemo(() => new Map(Object.values(tabs).map((tab) => [taskKey(tab), tab])), [tabs]);
  const summaries = useMemo(() => new Map(sessions.map((s) => [s.harness + ":" + s.id, s])), [sessions]);
  const all = Object.values(tabs).filter((t) => groupOf(t) || t.chat.shellTasks.some((c) => c.backgrounded));
  const project = (tab: { cwd: string }) =>
    workspace.worktreeSpaces.find((s) => s.path === tab.cwd)?.parentCwd ?? tab.cwd;
  const projectName = (cwd: string) => cwd.split("/").filter(Boolean).at(-1) || cwd;
  const space = (tab: { cwd: string }) => workspace.worktreeSpaces.find((s) => s.path === tab.cwd);
  const location = (tab: { cwd: string }) => [projectName(project(tab)), space(tab)?.name].filter(Boolean).join(" / ");
  const title = (tab: TabState) =>
    workspace.sessionAliases[resolveSessionKey(tab)] ||
    tab.title ||
    sessions.find((s) => s.id === tab.chat.sessionId && s.harness === tab.harness)?.title ||
    taskTitle(tab);
  const completedTitle = (row: CompletedTask) =>
    workspace.sessionAliases[row.sessionId ?? row.tabId] ||
    liveTabs.get(row.key)?.title ||
    summaries.get(row.key)?.title ||
    row.title;
  const projects = [...new Set([...all.map(project), ...completed.map(project)])];
  if (view.project && !projects.includes(view.project)) projects.push(view.project);
  const names = new Map<string, number>();
  for (const cwd of projects) names.set(projectName(cwd), (names.get(projectName(cwd)) ?? 0) + 1);
  const matches = (tab: TabState | CompletedTask, name: string) =>
    (!view.agent || tab.harness === view.agent) &&
    (!view.project || project(tab) === view.project) &&
    (name + " " + location(tab) + " " + tab.cwd).toLowerCase().includes(view.query.trim().toLowerCase());
  const filtered = all.filter((tab) => matches(tab, title(tab)));
  const results =
    view.agent || view.project || view.query.trim()
      ? completed.filter((row) => matches(row, completedTitle(row)))
      : completed;
  const sections = keys.map((key) => ({ key, tabs: sortTasks(filtered, key) }));
  const commands = filtered
    .flatMap((tab) => tab.chat.shellTasks.filter((t) => t.backgrounded).map((shell) => ({ tab, shell })))
    .sort((a, b) => a.shell.startedAt - b.shell.startedAt);
  const counts: [Filter, string, number][] = [
    ["all", "全部", sections.reduce((n, s) => n + s.tabs.length, 0)],
    ...sections.map(({ key, tabs }): [Filter, string, number] => [key, labels[key], tabs.length]),
    ["shell", labels.shell, commands.length],
    ["completed", labels.completed, results.length],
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
      } else useApp.getState().showToast("这项任务已处理或不再可用", "info");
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
    useApp.getState().showToast("暂时找不到对应会话，仍可查看完成摘要", "warn");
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
  const sectionTitle = (key: keyof typeof labels, count: number) => {
    const Chevron = view.collapsed.includes(key) ? IconChevronRight : IconChevronDown;
    return (
      <button
        className="surface-label flex w-full items-center gap-2 py-2 font-medium"
        aria-expanded={!view.collapsed.includes(key)}
        onClick={() => toggle(key)}
      >
        <Chevron size={13} className="text-muted" />
        {labels[key]} <span className={colors[key]}>{count}</span>
      </button>
    );
  };
  const empty = !counts.some(
    ([k, , n]) => k !== "all" && n > 0 && ((view.filter === "all" && k !== "completed") || view.filter === k),
  );
  return (
    <div className="@container relative flex min-h-0 flex-1">
      <section className="task-center flex min-w-0 flex-1 flex-col">
        <header
          data-tauri-drag-region
          className={`flex h-12 shrink-0 items-center gap-2 border-b border-line px-4 ${workspace.sidebarCollapsed ? "pl-[76px]" : ""}`}
        >
          {workspace.sidebarCollapsed && (
            <button className={action} onClick={toggleSidebarCollapsed} aria-label="展开侧边栏">
              <IconSidebar size={16} />
            </button>
          )}
          <button className={action} onClick={leaveTasks}>
            <IconArrowLeft size={15} />
            返回
          </button>
        </header>
        <div className="mx-auto flex min-h-0 w-full max-w-[1040px] flex-1 flex-col px-5">
          <h1 className="surface-title shrink-0 pb-4 pt-6 text-ink [@media(max-height:640px)]:pb-2 [@media(max-height:640px)]:pt-3">全局任务</h1>
          <div role="group" aria-label="任务筛选" className="-ml-3 flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line pl-0">
            {counts.map(([key, label, n]) => (
              <button
                key={key}
                aria-pressed={view.filter === key}
                onClick={() => patch({ filter: key, collapsed: view.collapsed.filter((k) => k !== key) })}
                className={`surface-label relative shrink-0 whitespace-nowrap rounded-t-md px-3 pb-2.5 pt-1.5 outline-none transition-colors hover:text-ink focus-visible:ring-1 focus-visible:ring-line-strong ${view.filter === key ? "text-ink after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-ink" : "text-muted"}`}
              >
                {label}{" "}
                <span className={`surface-meta ml-0.5 tabular-nums ${key === "all" || !n ? "text-muted" : colors[key]}`}>{n}</span>
              </button>
            ))}
          </div>
          <div className="mb-3 mt-4 flex shrink-0 flex-wrap gap-2">
            <label className={field + " flex h-8 min-w-[180px] flex-1 items-center gap-2 focus-within:border-line-strong"}>
              <IconSearch size={14} className="text-muted" />
              <input
                type="search"
                value={view.query}
                placeholder="搜索会话或项目"
                aria-label="搜索任务"
                className="min-w-0 flex-1 bg-transparent outline-none"
                onChange={(e) => patch({ query: e.target.value })}
              />
            </label>
            <SettingSelect
              filterLabel="筛选项目"
              value={view.project}
              options={[
                { value: "", label: "全部项目" },
                ...projects.map((p) => ({
                  value: p,
                  label: names.get(projectName(p)) === 1 ? projectName(p) : p,
                })),
              ]}
              onChange={(project) => patch({ project })}
            />
            <SettingSelect
              filterLabel="筛选 Agent"
              value={view.agent}
              options={[
                { value: "", label: "全部 Agent", icon: <IconLayers size={14} className="shrink-0 text-muted" /> },
                ...HARNESSES.map(({ id, label }) => ({ value: id, label, icon: <AgentIcon id={id} /> })),
              ]}
              onChange={(agent) => patch({ agent })}
            />
          </div>
          <div
            ref={scroll}
            onScroll={(e) => {
              memory.scroll = e.currentTarget.scrollTop;
            }}
            className="min-h-0 flex-1 overflow-y-auto pb-10"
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
                  <section key={key} className="mb-3">
                    {sectionTitle(key, rows.length)}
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
                {sectionTitle("shell", commands.length)}
                {!view.collapsed.includes("shell") &&
                  commands.map(({ shell, tab }) => (
                    <div
                      key={tab.id + ":" + shell.id}
                      className="flex items-center gap-3 border-b border-line px-2 py-3 text-[13px]"
                    >
                      <IconTerminal size={15} />
                      <div className="min-w-0 flex-1">
                        <code className="break-all">
                          {findShellCommand(tab.chat.items, shell.toolUseId) ||
                            shell.command ||
                            shell.description ||
                            shell.id}
                        </code>
                        <p className="truncate text-[12px] text-muted">
                          {location(tab)} · {title(tab)} · <AgentIcon id={tab.harness} /> {harnessLabel(tab.harness)}
                        </p>
                      </div>
                      <span className="tabular-nums">{duration(now - shell.startedAt)}</span>
                      {(shellLog(tab, shell) || (supportsCommands && tab.harness === "claude")) && (
                        <button className={action} onClick={() => setDialog({ id: tab.id, shell })}>
                          日志
                        </button>
                      )}
                      {supportsCommands && tab.harness === "claude" && <StopCommand tab={tab} shell={shell} />}
                      <button className={action} onClick={() => selectTab(tab.id)}>
                        查看会话
                      </button>
                    </div>
                  ))}
              </>
            )}
            {empty && (
              <div className="surface-label flex h-full min-h-48 flex-col items-center justify-center gap-3 text-ink/75">
                {view.filter === "all" && !view.query && !view.project && !view.agent ? (
                  <IconCheckCircle size={34} className="text-muted" />
                ) : view.filter === "completed" && !completed.length ? (
                  <IconCheckCircle size={34} className="text-muted" />
                ) : (
                  <IconSearch size={34} className="text-muted" />
                )}
                {view.filter === "all" && !view.query && !view.project && !view.agent
                  ? "当前没有需要处理的任务"
                  : view.filter === "completed" && !completed.length
                    ? "暂无已完成的任务"
                    : "没有匹配的任务"}
              </div>
            )}
          </div>
        </div>
        <RouterPanel />
      </section>
      {reviewing && review && (
        <aside
          className={`flex min-h-0 min-w-0 flex-col border-l border-line bg-canvas ${full ? "absolute inset-0 z-10" : "w-[54%] @max-[780px]:absolute @max-[780px]:inset-0 @max-[780px]:z-10 @max-[780px]:w-full"}`}
        >
          <header
            data-tauri-drag-region
            className={`flex h-12 shrink-0 items-center gap-1 border-b border-line pr-3 text-[13px] ${workspace.sidebarCollapsed ? (full ? "pl-[76px]" : "pl-5 @max-[780px]:pl-[76px]") : "pl-5"}`}
          >
            <span className="flex-1 truncate">Review · {title(reviewing)}</span>
            <button className={action} onClick={() => setFull(!full)} aria-label={full ? "退出全屏" : "全屏"}>
              {full ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
            </button>
            <button className={action} onClick={() => setReview(undefined)} aria-label="关闭 Review">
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
      ? "等待回答问题"
      : req.toolName === "ExitPlanMode"
        ? "等待计划审批"
        : [req.toolName, req.input.command || req.input.file_path || req.description].filter(Boolean).join(" · "));
  const firstQueuedImages = tab.task?.queuedImages?.[0]?.length ?? 0;
  const queuedSummary = firstQueuedImages
    ? tab.queuedPrompts[0]
      ? `[${firstQueuedImages} 张图片] ${tab.queuedPrompts[0]}`
      : `[${firstQueuedImages} 张图片]`
    : tab.queuedPrompts[0];
  const text =
    group === "pending"
      ? requestText
      : group === "running"
        ? task?.retry || current
        : group === "error"
          ? task?.error || "运行异常"
          : group === "queued"
            ? queuedSummary
            : result?.summary || reply || "本轮已完成";
  const time =
    group === "pending"
      ? "等待 " + duration(elapsed)
      : group === "running"
        ? duration(elapsed)
        : relativeTime(rowTime, now);
  const editQueue = queue || group === "queued" || (detailed && tab.queuedPrompts.length > 0);
  const meta = (
    <>
      {location} · <AgentIcon id={tab.harness} /> {harnessLabel(tab.harness)}
    </>
  );
  return (
    <article
      id={"task-" + tab.id}
      tabIndex={-1}
      className={`border-b border-line px-2 text-[13px] focus:bg-blue-soft focus:outline-none ${compact ? "py-2" : detailed ? "py-5" : "py-3"}`}
    >
      <div className="flex items-center gap-2">
        <span
          className={`h-2 w-2 shrink-0 rounded-full bg-current ${colors[group]} ${group === "running" ? "pulse-dot" : ""}`}
        />
        <button
          onClick={() => selectTab(tab.id)}
          title={title}
          className="surface-label min-w-0 truncate text-left hover:underline"
        >
          {title}
        </button>
        {compact && <span className="truncate text-xs text-muted">{meta}</span>}
        <span className="ml-auto shrink-0 text-xs tabular-nums text-muted">{time}</span>
      </div>
      <div className={compact ? "ml-4 flex flex-wrap items-center gap-x-2" : "ml-4"}>
        {!compact && (
          <p className="mt-1 truncate text-xs text-muted" title={tab.cwd}>
            {meta}
          </p>
        )}
        <div className="mt-1 flex min-w-0 flex-1 flex-wrap items-center gap-1">
          <button
            title={group === "unread" ? summaryHeadline(text) : text}
            className={`flex min-w-[110px] flex-1 items-start gap-1 break-all text-left hover:underline ${group === "error" ? "text-danger" : "text-ink/85"}`}
            onClick={() => setExpanded(!show)}
            aria-expanded={show}
          >
            {show ? (
              <IconChevronDown size={12} className="mt-1 shrink-0" />
            ) : (
              <IconChevronRight size={12} className="mt-1 shrink-0" />
            )}
            <span className={show && group !== "unread" ? "whitespace-pre-wrap" : "line-clamp-1"}>
              {group === "unread" ? (show ? "本轮摘要" : summaryHeadline(text)) : text}
            </span>
          </button>
          {group === "pending" && (
            <button className={primary} onClick={onProcess}>
              处理{chat.pending.length > 1 ? " (" + chat.pending.length + ")" : ""}
            </button>
          )}
          {(busy || !!task?.draft || !!(task?.draftImages?.length) || tab.queuedPrompts.length > 0) && group !== "queued" && (
            <button className={action} onClick={() => setQueue(!queue)}>
              {queue ? "收起" : busy ? "追加消息" : "查看队列"}
            </button>
          )}
          {busy && (
            <button
              className={action + " hover:text-danger"}
              disabled={chat.interruptRequested}
              onClick={() => void stop(tab.id)}
            >
              停止
            </button>
          )}
          {!busy && (
            <button className={action} onClick={() => selectTab(tab.id)}>
              查看会话
            </button>
          )}
          {group === "error" && (
            <button className={action} onClick={() => ignoreTaskError(tab.id)}>
              忽略
            </button>
          )}
          {group === "unread" && (
            <button className={action} onClick={() => onReview(turn?.key)}>
              Review
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted empty:hidden">
          {group === "pending" && <span>已运行 {duration(now - taskTime(tab, "running"))}</span>}
          {group === "running" && (
            <span className={inactive >= 600000 ? "text-warn" : ""}>
              {inactive >= 600000 ? "已有 " + Math.floor(inactive / 60000) + " 分钟无新活动" : relativeTime(lastActivityAt, now)}
            </span>
          )}
          {tab.queuedPrompts.length > 0 && (
            <button onClick={() => setQueue(true)}>排队 {tab.queuedPrompts.length} 条</button>
          )}
          {group === "unread" && results && results.length > 1 && <span>{results.length} 轮未读</span>}
          {group === "unread" && <ChangeStats files={files} />}
        </div>
        {group === "error" && task?.progress && (
          <p className="mt-1 line-clamp-2 break-all text-xs text-muted">中断前 · {task.progress}</p>
        )}
        {show && (
          <div className="mt-2 w-full space-y-2 break-words border-l-2 border-line pl-3 text-[12.5px] text-muted empty:hidden">
            {group === "unread" && (
              <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-[13px] [&_.prose-chat]:leading-[1.6]">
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
                    <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-[12.5px] [&_.prose-chat]:leading-[1.55]">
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
                      Review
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

function QueueImageStrip({
  images,
  onPreview,
  onRemove,
}: {
  images: UserImage[];
  onPreview: (index: number) => void;
  onRemove?: (id: string) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {images.map((image, idx) => (
        <div key={image.id} className="group relative">
          <img
            src={`data:${image.mediaType};base64,${image.data}`}
            alt={`图片 ${idx + 1}`}
            title="双击查看大图"
            onDoubleClick={() => onPreview(idx)}
            className="h-12 w-12 cursor-zoom-in rounded-lg border border-line bg-canvas object-cover transition-opacity hover:opacity-90"
          />
          {onRemove && (
            <button
              type="button"
              aria-label="移除图片"
              title="移除图片"
              onClick={() => onRemove(image.id)}
              className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-line bg-surface-elevated text-muted shadow-sm transition-colors hover:bg-hover hover:text-ink"
            >
              <IconX size={10} />
            </button>
          )}
        </div>
      ))}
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
  const queuedImages = tab.task?.queuedImages ?? [];
  const supportsImages = !(isAcp(tab.harness) && tab.chat.acp?.supportsImages === false);
  const setDraft = (text: string) => setTaskDraft(tab.id, text);
  const [editing, setEditing] = useState<{ index: number; original: string; value: string; images: UserImage[] }>();
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [preview, setPreview] = useState<{ images: UserImage[]; index: number } | null>(null);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing || tab.queuedPrompts[editing.index] === editing.original) return;
    const shifted =
      editing.index > 0 && tab.queuedPrompts[editing.index - 1] === editing.original
        ? editing.index - 1
        : tab.queuedPrompts.indexOf(editing.original);
    setEditing(shifted < 0 ? undefined : { ...editing, index: shifted });
  }, [tab.queuedPrompts, editing]);

  const attachFiles = async (fileList: FileList | File[], target: "draft" | "edit" = "draft") => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (!supportsImages) {
      showToast("此运行环境不支持图片", "warn");
      return;
    }
    const nativePaths: string[] = [];
    const browserFiles: File[] = [];
    for (const file of files) {
      const path = (file as File & { path?: string }).path;
      if (path) nativePaths.push(path);
      else browserFiles.push(file);
    }
    if (nativePaths.length > 0 && target === "draft") {
      await addTaskImagePaths(tab.id, nativePaths);
    }
    if (browserFiles.length > 0) {
      const images = await readUserImagesFromFiles(browserFiles);
      if (images.length === 0) {
        showToast("追加消息仅支持添加图片文件", "warn");
        return;
      }
      if (target === "edit") {
        setEditing((prev) => (prev ? { ...prev, images: [...prev.images, ...images] } : prev));
      } else {
        addTaskDraftImages(tab.id, images);
      }
    }
  };

  const handlePasteImages = (event: ClipboardEvent<HTMLTextAreaElement>, target: "draft" | "edit") => {
    const imageFiles = extractClipboardImageFiles(event.clipboardData);
    if (imageFiles.length === 0) return;
    event.preventDefault();
    void attachFiles(imageFiles, target);
  };

  const handlePickImages = async () => {
    if (!supportsImages) {
      showToast("此运行环境不支持图片", "warn");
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
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    if (!dragOver) setDragOver(true);
  };
  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDragOver(false);
    void attachFiles(event.dataTransfer.files);
  };

  return (
    <div
      data-task-queue-drop={tab.id}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={`mt-2 w-full space-y-2 rounded-lg bg-surface p-2 transition-colors ${
        dragOver ? "ring-1 ring-blue bg-blue-soft/30" : ""
      }`}
    >
      {tab.queuedPrompts.map((prompt, i) => {
        const itemImages = queuedImages[i] ?? [];
        const isEditing = editing?.index === i && editing.original === prompt;
        return (
          <div className="space-y-1.5" key={i}>
            <div className="flex items-center gap-1">
              <span className="mr-1 text-xs text-muted">{i + 1}.</span>
              {isEditing ? (
                <>
                  <textarea
                    aria-label="编辑排队消息"
                    className={field + " flex-1"}
                    value={editing.value}
                    onPaste={(e) => handlePasteImages(e, "edit")}
                    onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                  />
                  <button className={action} onClick={() => setEditing(undefined)}>
                    取消
                  </button>
                  <button
                    className={action}
                    disabled={!editing.value.trim() && editing.images.length === 0}
                    onClick={() => {
                      updateQueuedPrompt(i, editing.value, tab.id, editing.images);
                      setEditing(undefined);
                    }}
                  >
                    保存
                  </button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                    {prompt || (itemImages.length > 0 ? `[${itemImages.length} 张图片]` : "")}
                  </span>
                  <button
                    className={action}
                    onClick={() => setEditing({ index: i, original: prompt, value: prompt, images: itemImages })}
                  >
                    编辑
                  </button>
                  <button
                    className={action}
                    onClick={() => {
                      removeQueuedPrompt(i, tab.id);
                      setEditing(undefined);
                    }}
                  >
                    删除
                  </button>
                </>
              )}
            </div>
            {(isEditing ? editing.images : itemImages).length > 0 && (
              <div className="ml-4">
                <QueueImageStrip
                  images={isEditing ? editing.images : itemImages}
                  onPreview={(idx) => setPreview({ images: isEditing ? editing.images : itemImages, index: idx })}
                  onRemove={
                    isEditing
                      ? (id) =>
                          setEditing((prev) =>
                            prev ? { ...prev, images: prev.images.filter((img) => img.id !== id) } : prev,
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
          <QueueImageStrip
            images={draftImages}
            onPreview={(idx) => setPreview({ images: draftImages, index: idx })}
            onRemove={(id) => removeTaskDraftImage(tab.id, id)}
          />
          <div className="flex items-end gap-2">
            <textarea
              aria-label="追加消息"
              placeholder={supportsImages ? "输入后续指令，支持粘贴、拖拽或添加图片…" : "输入后续指令…"}
              className={field + " flex-1"}
              value={draft}
              onPaste={(e) => handlePasteImages(e, "draft")}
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
                if (e.target.files?.length) void attachFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              disabled={!supportsImages}
              title={supportsImages ? "添加图片" : "此运行环境不支持图片"}
              aria-label="添加图片"
              onClick={() => void handlePickImages()}
              className={action + " h-[34px] w-[34px] border border-line bg-canvas !p-0 hover:border-line-strong"}
            >
              <IconImage size={15} />
            </button>
            <button
              className={primary}
              disabled={!draft.trim() && draftImages.length === 0}
              onClick={submitDraft}
            >
              加入排队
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
            继续执行
          </button>
        </div>
      )}
      {preview && (
        <UserImageLightbox
          images={preview.images}
          index={preview.index}
          onChangeIndex={(index) => setPreview((prev) => (prev ? { ...prev, index } : null))}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

function StopCommand({ tab, shell }: { tab: TabState; shell: ShellTask }) {
  const [stopping, setStopping] = useState(false);
  return (
    <button
      className={action + " hover:text-danger"}
      disabled={stopping}
      onClick={async () => {
        if (
          !bridge.shellTask ||
          !useApp.getState().tabs[tab.id]?.chat.shellTasks.some((t) => t.id === shell.id && t.backgrounded)
        )
          return;
        setStopping(true);
        try {
          await bridge.shellTask(tab.id, shell.id, true);
          useApp.setState((s) => {
            const current = s.tabs[tab.id];
            if (!current) return {};
            return {
              tabs: {
                ...s.tabs,
                [tab.id]: {
                  ...current,
                  chat: {
                    ...current.chat,
                    shellTasks: current.chat.shellTasks.filter(
                      (t) => t.id !== shell.id || t.startedAt !== shell.startedAt,
                    ),
                  },
                },
              },
            };
          });
        } catch (error) {
          useApp.getState().showToast((error as Error)?.message || "无法停止后台命令", "error");
          setStopping(false);
        }
      }}
    >
      {stopping ? "停止中" : "停止"}
    </button>
  );
}

function CommandLog({ tab, shell }: { tab: TabState; shell: ShellTask }) {
  const [log, setLog] = useState(shellLog(tab, shell) || "");
  const running = tab.chat.shellTasks.some((t) => t.id === shell.id);
  useEffect(() => {
    if (!bridge.shellTask || tab.harness !== "claude") return;
    let disposed = false;
    let timer: number;
    const poll = async () => {
      try {
        const result = await bridge.shellTask!(tab.id, shell.id, false);
        if (disposed) return;
        setLog((result.truncated ? "…\n" : "") + (result.output || "暂无输出"));
        if (running) timer = window.setTimeout(poll, 2000);
      } catch (error) {
        if (!disposed) setLog((old) => old || (error as Error)?.message || "无法读取日志");
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [tab.id, tab.harness, shell.id, running]);
  return <pre className="select-text whitespace-pre-wrap break-all">{log || "正在读取…"}</pre>;
}

function shellLog(tab: TabState, shell: ShellTask) {
  if (!shell.toolUseId) return;
  for (const item of tab.chat.items) {
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks)
      if (block.kind === "tool" && block.id === shell.toolUseId) return block.result?.text;
  }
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
      className="m-auto max-h-[85vh] w-[min(640px,90vw)] overflow-auto rounded-2xl border border-line bg-surface-elevated p-5 text-[13px] text-ink shadow-xl backdrop:bg-black/25"
    >
      <header className="mb-3 flex items-center gap-3">
        <span className="flex-1 break-all font-medium">
          <AgentIcon id={tab.harness} /> {harnessLabel(tab.harness)} · {title}
        </span>
        <button className={action} onClick={close} aria-label="关闭">
          <IconX size={16} />
        </button>
      </header>
      {"shell" in dialog ? (
        <CommandLog tab={tab} shell={dialog.shell} />
      ) : (
        <>
          <details className="mb-4 space-y-2 whitespace-pre-wrap break-words text-muted">
            <summary className="cursor-pointer">查看上下文</summary>
            {prompt && <p>你 · {prompt}</p>}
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
      {files.length} 个文件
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
    <div className="mt-1.5 divide-y divide-line/50 overflow-hidden rounded-lg border border-line bg-surface/45">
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
              title={`在 Review 中查看 ${path}`}
              className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12.5px]"
            >
              <FileTypeBadge fileName={formatted.fileName} />
              <span className="shrink-0 font-medium text-ink">{formatted.fileName}</span>
              {f.status === "added" && (
                <span className="shrink-0 font-mono text-[10px] font-semibold text-ok">A</span>
              )}
              {f.status === "deleted" && (
                <span className="shrink-0 font-mono text-[10px] font-semibold text-danger">D</span>
              )}
              {f.status === "renamed" && (
                <span className="shrink-0 font-mono text-[10px] font-semibold text-warn">R</span>
              )}
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
                {formatted.compactDir || path}
              </span>
              {f.isBinary ? (
                <span className="shrink-0 font-mono text-[11px] text-subtle">二进制</span>
              ) : (
                (f.additions !== null || f.deletions !== null) && (
                  <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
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
                title={`跳转到源文件 ${path}`}
                aria-label={`跳转到 ${formatted.fileName}`}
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
      className={`border-b border-line px-2 text-[13px] ${compact ? "py-2" : density === "detailed" ? "py-5" : "py-3"}`}
    >
      <div className="flex items-center gap-2">
        <IconCheckCircle size={14} className="shrink-0 text-ok" />
        <button
          onClick={open}
          className="surface-label min-w-0 truncate text-left hover:underline"
          title={title}
        >
          {title}
        </button>
        {unread && <span className="shrink-0 text-xs text-blue">未读</span>}
        {compact && <span className="truncate text-xs text-muted">{meta}</span>}
        <time className="ml-auto shrink-0 text-xs tabular-nums text-muted" title={date.toLocaleString()}>
          {date.toLocaleString("zh-CN", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })}
        </time>
      </div>
      <div className="ml-[22px]">
        {!compact && (
          <div className="mt-1 truncate text-xs text-muted" title={row.cwd}>
            {meta}
          </div>
        )}
        <div className="mt-1 flex items-start gap-1">
          <button
            className="flex min-w-0 flex-1 items-start gap-1 py-1 text-left"
            onClick={() => setExpanded(!show)}
            aria-expanded={show}
            title={headline}
          >
            {show ? (
              <IconChevronDown size={12} className="mt-1 shrink-0" />
            ) : (
              <IconChevronRight size={12} className="mt-1 shrink-0" />
            )}
            <span className="line-clamp-1 break-all text-ink/90">
              {show ? "完成摘要" : headline}
            </span>
          </button>
          <button className={action} onClick={open}>
            查看会话
          </button>
          <button className={action} onClick={() => onReview(turn?.key)}>
            Review
          </button>
        </div>
        <div className="text-xs text-muted empty:hidden">
          <ChangeStats files={turn?.files} />
        </div>
        {show && (
          <div className="mt-2 space-y-2 border-l-2 border-line pl-3">
            <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-[13px] [&_.prose-chat]:leading-[1.6]">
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
