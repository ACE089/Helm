import { useQueueEdit } from "../chat/queue-edits";
import { missingQueueImage } from "../chat/queue-images";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent } from "react";
import type { CompletedTask } from "../completed-tasks";
import { canRunWorker, rejectsImages, completedReviewTab, useApp, type TabState, type ReviewRevealRequest } from "../app-store";
import { bridge } from "../bridge";
import {
  attachmentDisplayLabel,
  formatQueuedAttachmentSummary,
  imagesToAttachments,
  normalizeAttachments,
  reindexAttachments,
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
import { Disclosure } from "./AnimatedHeight";
import { fileDropZoneTone } from "./FileDropHint";
import { fileDropHandler } from "./file-drag";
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
import { ProjectAvatarMark, ProjectBadge } from "./ProjectBadge";
import { ReviewPane } from "./ReviewPane";
import { SelectionThumb } from "./SelectionMotion";
import { SettingSelect } from "./SettingSelect";
import {
  HarnessIcon,
  IconAlertCircle,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconFile,
  IconFileDiff,
  IconGrid,
  IconImage,
  IconJumpToSource,
  IconLayers,
  IconList,
  IconMaximize,
  IconMinimize,
  IconPaperclip,
  IconPlus,
  IconRouter,
  IconSearch,
  IconShieldQuestion,
  IconSideChat,
  IconStop,
  IconTerminal,
  IconVideo,
  IconX,
} from "./Icons";

function AgentIcon({ id }: { id: TabState["harness"] }) {
  return <HarnessIcon id={id} size={14} className="inline-block shrink-0 align-[-2px]" />;
}

// Balance the compact title against the taller action row.
const compactTaskPadding = "px-3.5 pt-3 pb-2";
const iconButton =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45";
const action =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1 rounded-[7px] px-2 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45";
const actionActive =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1 rounded-[7px] bg-active/80 px-2 text-ui-xs font-medium text-ink transition-colors hover:bg-active disabled:opacity-45";
const dangerAction =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1 rounded-[7px] px-2 text-ui-xs font-medium text-muted transition-colors hover:bg-danger-soft hover:text-danger disabled:opacity-45";
const primary =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1 rounded-[7px] bg-accent px-2.5 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-88 disabled:opacity-40";
const field =
  "min-w-0 rounded-[9px] border border-line-default bg-canvas px-2.5 py-1.5 text-ui text-ink outline-none transition-colors focus:border-line-strong";

const dotColors: Record<LabelKey, string> = {
  pending: "bg-warn",
  running: "bg-blue",
  error: "bg-danger",
  unread: "bg-ok",
  queued: "bg-subtle",
  shell: "bg-subtle",
  completed: "bg-ok",
};

const badgeTones: Record<Group, string> = {
  pending: "bg-warn-soft text-warn",
  running: "bg-blue-soft text-blue",
  error: "bg-danger-soft text-danger",
  unread: "bg-ok-soft text-ok",
  queued: "bg-hover text-muted",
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

function AgentTile({
  harness,
  compact = false,
  terminal = false,
  tone,
}: {
  harness?: TabState["harness"];
  compact?: boolean;
  terminal?: boolean;
  tone?: Group | "shell" | "completed";
}) {
  return (
    <span
      aria-hidden="true"
      data-tone={tone}
      className={`task-agent-tile relative inline-flex shrink-0 items-center justify-center ${
        compact && !terminal ? "mt-1.5" : "mt-0.5"
      } ${
        compact ? "size-8 rounded-[9px]" : "size-9 rounded-[10px]"
      }`}
    >
      {terminal ? (
        <IconTerminal size={compact ? 15 : 16} className="text-muted" />
      ) : (
        harness && <HarnessIcon id={harness} size={compact ? 16 : 18} />
      )}
    </span>
  );
}

function StatusTimeBadge({
  group,
  time,
  tooltip,
}: {
  group: Group;
  time: string;
  tooltip?: string;
}) {
  if (group === "running") {
    return (
      <span
        title={tooltip}
        className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full bg-blue-soft/80 px-2 py-[3px] text-ui-xs font-medium leading-none tabular-nums text-blue"
      >
        <span aria-hidden="true" className="pulse-dot !size-[6px] bg-blue" />
        <span>{time}</span>
      </span>
    );
  }
  if (group === "pending") {
    return (
      <span
        title={tooltip}
        className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full bg-warn-soft/85 px-2 py-[3px] text-ui-xs font-medium leading-none tabular-nums text-warn"
      >
        <span aria-hidden="true" className="pulse-dot !size-[6px] bg-warn" />
        <span>{time}</span>
      </span>
    );
  }
  if (group === "error") {
    return (
      <span
        title={tooltip}
        className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full bg-danger-soft/80 px-2 py-[3px] text-ui-xs font-medium leading-none tabular-nums text-danger"
      >
        <IconAlertCircle size={11.5} className="shrink-0" />
        <span>{time}</span>
      </span>
    );
  }
  if (group === "unread") {
    return (
      <span
        title={tooltip}
        className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-ui-xs tabular-nums text-muted"
      >
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-ok" />
        <span>{time}</span>
      </span>
    );
  }
  return (
    <span
      title={tooltip}
      className="ml-auto inline-flex shrink-0 items-center gap-1 text-ui-xs tabular-nums text-muted"
    >
      <IconClock size={11.5} className="shrink-0 text-subtle" />
      <span>{time}</span>
    </span>
  );
}

function TaskStepsList({ steps }: { steps: string[] }) {
  if (!steps.length) return null;
  return (
    <ul className="space-y-1">
      {steps.map((step, i) => {
        const sep = step.indexOf(" · ");
        const status = sep > 0 ? step.slice(0, sep) : "";
        const body = sep > 0 ? step.slice(sep + 3) : step;
        return (
          <li key={i} className="flex items-baseline gap-2 text-ui-xs leading-[1.5]">
            {status && (
              <span className="shrink-0 rounded bg-hover px-1.5 py-px text-[10.5px] font-medium text-muted">
                {status}
              </span>
            )}
            <span className="min-w-0 break-all font-mono text-[11.5px] text-ink/80">{body}</span>
          </li>
        );
      })}
    </ul>
  );
}

type Review = { id: string; archived?: TabState; request: ReviewRevealRequest };
type Dialog = { id: string; requestId: string } | { id: string; shell: ShellTask };

export function TaskCenter() {
  const isPageActive = useApp((s) => s.tasksOpen && s.globalPage === "tasks");
  const plugins = useApp((s) => s.plugins);
  const tabs = useApp((s) => s.tabs);
  const workspace = useApp((s) => s.workspace);
  const sessions = useApp((s) => s.sessions);
  const target = useApp((s) => s.taskTarget);
  const version = useApp((s) => s.cliVersion);
  const density = useApp((s) => s.settings.taskDensity);
  const [avatarRefreshTick, setAvatarRefreshTick] = useState(0);
  useEffect(() => {
    if (isPageActive) setAvatarRefreshTick((n) => n + 1);
  }, [isPageActive]);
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
  const locationParts = (tab: { cwd: string }) => {
    const { projectCwd, spaceName } = resolve(tab.cwd);
    const name = projectName(projectCwd);
    return {
      projectCwd,
      projectDisplayName: name,
      spaceName,
      location: [name, spaceName].filter(Boolean).join(" / "),
    };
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
    (!view.query.trim() || [name, locationParts(tab).location, tab.cwd, "result" in tab ? tab.result.prompt : taskTitle(tab)]
      .some((value) => value?.toLowerCase().includes(view.query.trim().toLowerCase())));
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
    ...sections.map(({ key, tabs: rows }): [Filter, string, number] => [key, filterLabel(key), rows.length]),
    ["shell", filterLabel("shell"), commands.length],
    ["completed", filterLabel("completed"), results.length],
  ];
  const hasFilters = Boolean(view.query.trim() || selectedProject || view.agent);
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
    const collapsed = view.collapsed.includes(key);
    return (
      <button
        type="button"
        className="group/sec mb-2 flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-hover/55"
        aria-expanded={!collapsed}
        onClick={() => toggle(key)}
      >
        {key === "shell" ? (
          <IconTerminal size={13} className="shrink-0 text-muted" />
        ) : (
          <span
            aria-hidden="true"
            className={`size-[7px] shrink-0 rounded-full ${dotColors[key]} ${key === "running" || key === "pending" ? "pulse-dot" : ""}`}
          />
        )}
        <span className="text-ui-xs font-semibold tracking-[0.01em] text-ink/90">{filterLabel(key)}</span>
        <span className="rounded-full bg-hover px-1.5 py-px text-[10.5px] font-medium leading-[14px] tabular-nums text-muted">
          {count}
        </span>
        <IconChevronDown
          size={12.5}
          className={`text-subtle transition-transform duration-150 motion-reduce:transition-none group-hover/sec:text-muted ${
            collapsed ? "-rotate-90" : ""
          }`}
        />
      </button>
    );
  };
  const empty = !counts.some(
    ([k, , n]) => k !== "all" && n > 0 && ((view.filter === "all" && k !== "completed") || view.filter === k),
  );
  const compact = density === "compact";
  const cardStackGap = compact ? "space-y-2" : "space-y-2.5";

  return (
    <div className="@container relative flex min-h-0 flex-1">
      <section className="task-center min-w-0 flex-1">
        <div className="task-layout flex h-full min-h-0 flex-col">
          <div className="task-pane flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
            <header
              data-tauri-drag-region
              className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-4"
            >
              <button
                type="button"
                className={iconButton}
                onClick={leaveTasks}
                aria-label={msg("返回")}
                title={msg("返回会话")}
              >
                <IconArrowLeft size={16} />
              </button>
              <h1
                className="text-[15px] font-semibold tracking-[-0.015em] text-ink-strong"
                data-tauri-drag-region
              >
                {msg("全局任务")}
              </h1>
            </header>
            <div className="task-body-inner mx-auto flex min-h-0 w-full max-w-[920px] flex-1 flex-col px-6">
              <div className="task-filters flex shrink-0 flex-wrap items-center gap-2 pb-3.5 pt-5">
                <label className="task-search flex h-[34px] min-w-[180px] flex-1 items-center gap-2 rounded-[10px] px-3">
                  <IconSearch size={14} className="shrink-0 text-subtle" />
                  <input
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    type="search"
                    value={view.query}
                    placeholder={msg("搜索会话或项目")}
                    aria-label={msg("搜索任务")}
                    className="min-w-0 flex-1 bg-transparent text-ui-sm text-ink outline-none placeholder:text-subtle"
                    onChange={(e) => patch({ query: e.target.value })}
                  />
                  {view.query && (
                    <button
                      type="button"
                      aria-label={msg("清除搜索")}
                      title={msg("清除搜索")}
                      onClick={() => patch({ query: "" })}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconX size={12} />
                    </button>
                  )}
                </label>
                <SettingSelect
                  filterLabel={msg("筛选项目")}
                  value={selectedProject}
                  options={[
                    { value: "", label: msg("全部项目"), icon: <IconGrid size={13.5} className="shrink-0 text-muted" /> },
                    ...projects.map((p) => ({
                      value: p,
                      label: names.get(projectName(p)) === 1 ? projectName(p) : p,
                      icon: <ProjectAvatarMark cwd={p} size="xs" refreshTick={avatarRefreshTick} />,
                    })),
                  ]}
                  onChange={(project) => patch({ project })}
                />
                <SettingSelect
                  filterLabel={msg("筛选 Agent")}
                  value={view.agent}
                  options={[
                    { value: "", label: msg("全部 Agent"), icon: <IconLayers size={14} className="shrink-0 text-muted" /> },
                    ...[...BUILTINS, ...plugins.map((p) => ({ id: p.id, label: p.name }))].map(({ id, label }) => ({
                      value: id,
                      label,
                      icon: <AgentIcon id={id} />,
                    })),
                  ]}
                  onChange={(agent) => patch({ agent })}
                />
              </div>
              <div
                role="tablist"
                aria-label={msg("任务筛选")}
                className="task-tabs relative mb-1.5 flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line"
              >
                <SelectionThumb value={view.filter} underline />
                {counts
                  .filter(([key, , n]) => n || key === "all" || key === "completed" || view.filter === key)
                  .map(([key, label, n]) => {
                    const isSelected = view.filter === key;
                    const isGroupKey = key !== "all" && key !== "shell" && key !== "completed";
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => patch({ filter: key, collapsed: view.collapsed.filter((k) => k !== key) })}
                        className={`relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 pb-2.5 pt-1 text-ui-sm transition-colors hover:text-ink focus-visible:outline-offset-[-2px] ${
                          key === "completed" ? "ml-auto" : ""
                        } ${isSelected ? "font-semibold text-ink-strong" : "font-medium text-muted"}`}
                      >
                        {key === "completed" && (
                          <IconCheckCircle size={13} className={isSelected ? "text-ok" : "text-subtle"} />
                        )}
                        <span>{label}</span>
                        <span
                          className={`min-w-[18px] rounded-full px-1.5 py-px text-center text-[11px] font-medium leading-[15px] tabular-nums ${
                            !isGroupKey || !n
                              ? isSelected
                                ? "bg-active text-ink-strong"
                                : "bg-hover text-muted"
                              : badgeTones[key]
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
                className="-mx-1.5 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-8 pt-2"
              >
                {view.filter === "completed" && results.length > 0 && (
                  <div className={`pt-1 ${cardStackGap}`}>
                    {results.map((row) => {
                      const liveTab = liveTabs.get(row.key);
                      const loc = locationParts(row);
                      return (
                        <CompletedRow
                          key={row.key}
                          row={row}
                          liveTab={liveTab}
                          title={completedTitle(row)}
                          projectCwd={loc.projectCwd}
                          projectDisplayName={loc.projectDisplayName}
                          spaceName={loc.spaceName}
                          location={loc.location}
                          unread={!!liveTab?.unread}
                          avatarRefreshTick={avatarRefreshTick}
                          open={() => openCompleted(row)}
                          onReview={(turn, filePath) => openReview(liveTab ?? completedReviewTab(row), turn, filePath)}
                        />
                      );
                    })}
                  </div>
                )}
                {sections.map(
                  ({ key, tabs: rows }) =>
                    rows.length > 0 &&
                    (view.filter === "all" || view.filter === key) && (
                      <section key={key} className={view.filter === "all" ? "mt-4 first:mt-1" : "pt-1"}>
                        {view.filter === "all" && sectionTitle(key, rows.length)}
                        <Disclosure>
                          {!view.collapsed.includes(key) && (
                            <div className={`-mx-1 px-1 py-0.5 ${cardStackGap}`}>
                              {rows.map((tab) => {
                                const loc = locationParts(tab);
                                return (
                                  <TaskRow
                                    key={tab.id}
                                    tab={tab}
                                    group={key}
                                    title={title(tab)}
                                    projectCwd={loc.projectCwd}
                                    projectDisplayName={loc.projectDisplayName}
                                    spaceName={loc.spaceName}
                                    location={loc.location}
                                    now={now}
                                    avatarRefreshTick={avatarRefreshTick}
                                    onReview={(turn, filePath) => openReview(tab, turn, filePath)}
                                    onProcess={() => setDialog({ id: tab.id, requestId: tab.chat.pending[0].requestId })}
                                  />
                                );
                              })}
                            </div>
                          )}
                        </Disclosure>
                      </section>
                    ),
                )}
                {commands.length > 0 && (view.filter === "all" || view.filter === "shell") && (
                  <section className={view.filter === "all" ? "mt-4 first:mt-1" : "pt-1"}>
                    {view.filter === "all" && sectionTitle("shell", commands.length)}
                    <Disclosure>
                      {!view.collapsed.includes("shell") && (
                        <div className={`-mx-1 px-1 py-0.5 ${cardStackGap}`}>
                          {commands.map(({ shell, tab }) => {
                            const loc = locationParts(tab);
                            return (
                              <article
                                key={tab.id + ":" + shell.id}
                                data-compact={compact ? "true" : undefined}
                                className={`task-card relative rounded-[14px] text-ui ${
                                  compact ? "px-3.5 py-2.5" : "px-4 py-3.5"
                                }`}
                              >
                                <div className={`flex items-start ${compact ? "gap-2.5" : "gap-3"}`}>
                                  <AgentTile terminal compact={compact} tone="shell" />
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-start gap-2.5">
                                      <code className="min-w-0 flex-1 break-all rounded-[7px] bg-surface/85 px-2 py-1 text-code-sm text-ink-strong">
                                        {findShellCommand(tab.chat.items, shell.toolUseId) ||
                                          shell.command ||
                                          shell.description ||
                                          shell.id}
                                      </code>
                                      <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-[3px] text-ui-xs font-medium leading-none tabular-nums text-muted">
                                        <span aria-hidden="true" className="pulse-dot !size-[6px] bg-blue" />
                                        <span>{duration(now - shell.startedAt)}</span>
                                      </span>
                                    </div>
                                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5">
                                      <ProjectBadge
                                        cwd={loc.projectCwd}
                                        name={loc.projectDisplayName}
                                        spaceName={loc.spaceName}
                                        title={loc.location + " · " + harnessLabel(tab.harness)}
                                        compact={compact}
                                        refreshTick={avatarRefreshTick}
                                      />
                                      <span aria-hidden="true" className="text-ui-xs text-subtle/60 select-none">·</span>
                                      <span className="min-w-0 truncate text-ui-xs text-muted">{title(tab)}</span>
                                      <span aria-hidden="true" className="task-harness-meta text-ui-xs text-subtle/60 select-none">·</span>
                                      <span className="task-harness-meta inline-flex shrink-0 items-center gap-1 text-ui-xs text-subtle">
                                        <AgentIcon id={tab.harness} />
                                        <span>{harnessLabel(tab.harness)}</span>
                                      </span>
                                      <div className="task-card-actions -mr-1.5 ml-auto flex shrink-0 items-center gap-0.5">
                                        {(findToolResult(tab.chat.items, shell.toolUseId) ||
                                          (supportsCommands && tab.harness === "claude")) && (
                                          <button
                                            type="button"
                                            className={action}
                                            onClick={() => setDialog({ id: tab.id, shell })}
                                          >
                                            <IconTerminal size={12} />
                                            <span>{msg("日志")}</span>
                                          </button>
                                        )}
                                        {supportsCommands && (
                                          <StopTaskButton chat={tab.chat} task={shell} tabId={tab.id} label />
                                        )}
                                        <button
                                          type="button"
                                          className={action}
                                          onClick={() => selectTab(tab.id)}
                                        >
                                          <IconSideChat size={12} />
                                          <span>{msg("查看会话")}</span>
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      )}
                    </Disclosure>
                  </section>
                )}
                {empty && (
                  <div className="flex h-full min-h-56 flex-col items-center justify-center gap-2 text-center">
                    <div className="router-emblem mb-1.5 flex size-12 items-center justify-center rounded-2xl text-muted">
                      {view.filter === "all" && !hasFilters ? (
                        <IconCheckCircle size={22} />
                      ) : view.filter === "completed" && !completed.length ? (
                        <IconCheckCircle size={22} />
                      ) : (
                        <IconSearch size={20} />
                      )}
                    </div>
                    <p className="text-[14.5px] font-semibold tracking-[-0.01em] text-ink-strong">
                      {view.filter === "all" && !hasFilters
                        ? msg("当前没有需要处理的任务")
                        : view.filter === "completed" && !completed.length
                          ? msg("暂无已完成的任务")
                          : msg("没有匹配的任务")}
                    </p>
                    {view.filter === "all" && !hasFilters && (
                      <p className="max-w-[28em] text-ui-sm leading-relaxed text-muted">
                        {msg("你可以在下方 Router 中查找历史会话或派发新任务")}
                      </p>
                    )}
                    {hasFilters && (
                      <button
                        type="button"
                        onClick={() => patch({ query: "", project: "", agent: "" })}
                        className="mt-1.5 inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-line-default bg-surface px-3 text-ui-xs font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover"
                      >
                        <IconX size={12} className="text-muted" />
                        <span>{msg("清除筛选")}</span>
                      </button>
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
          className={`flex min-h-0 min-w-0 flex-col border-l border-line bg-canvas ${
            full
              ? "absolute inset-0 z-10"
              : "w-[54%] @max-[780px]:absolute @max-[780px]:inset-0 @max-[780px]:z-10 @max-[780px]:w-full"
          }`}
        >
          <header
            data-tauri-drag-region
            className="flex h-12 shrink-0 items-center gap-1 border-b border-line pl-5 pr-3 text-ui"
          >
            <span className="flex-1 truncate font-medium text-ink">
              <span className="font-normal text-muted">{msg("审查")} · </span>
              {title(reviewing)}
            </span>
            <button
              type="button"
              className={iconButton}
              onClick={() => setFull(!full)}
              aria-label={full ? msg("退出全屏") : msg("全屏")}
            >
              {full ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
            </button>
            <button
              type="button"
              className={iconButton}
              onClick={() => setReview(undefined)}
              aria-label={msg("关闭 Review")}
            >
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
          title={locationParts(active).location + " / " + title(active)}
          close={() => setDialog(undefined)}
        />
      )}
    </div>
  );
}

function AskRouter({ tab }: { tab: TabState }) {
  const enabled = useRouter((s) => !!s.prefs.path && !s.busy && !s.titlePreview);
  const bound = useRouter((s) => s.expanded && s.prefs.bound?.tabId === tab.id);
  const available = useApp((s) => canRunWorker(s, tab.harness));
  if (!enabled || !available) return null;
  return (
    <button
      type="button"
      aria-label={msg("在 Router 中询问此会话")}
      title={msg("在 Router 中询问此会话")}
      className={`inline-flex size-[26px] shrink-0 items-center justify-center rounded-[7px] transition-colors focus-visible:opacity-100 ${
        bound
          ? "bg-blue-soft text-blue opacity-100"
          : "text-muted opacity-75 hover:bg-hover hover:text-ink group-hover/task:opacity-100"
      }`}
      onClick={() => {
        const target = catalog().find((c) => c.ref.tabId === tab.id);
        if (!target) return;
        configure({ bound: target.ref });
        useRouter.setState({ expanded: true, report: undefined });
        requestAnimationFrame(() => document.getElementById("router-message")?.focus());
      }}
    >
      <IconRouter size={14.5} />
    </button>
  );
}

function TaskRow({
  tab,
  group,
  title,
  projectCwd,
  projectDisplayName,
  spaceName,
  location,
  now,
  avatarRefreshTick,
  onReview,
  onProcess,
}: {
  tab: TabState;
  group: Group;
  title: string;
  projectCwd: string;
  projectDisplayName: string;
  spaceName?: string;
  location: string;
  now: number;
  avatarRefreshTick: number;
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
  const { selectTab, stop, ignoreTaskError, markTaskRead, openFileInWorkbench } = useApp.getState();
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
        ? current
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
  const hasDetails =
    group === "unread" ||
    Boolean(prompt) ||
    steps.length > 0 ||
    Boolean(files?.length);

  const actionButtons = (
    <>
      <AskRouter tab={tab} />
      {group === "pending" && (
        <button type="button" className={primary + " ml-0.5"} onClick={onProcess}>
          <IconShieldQuestion size={12.5} />
          <span>{chat.pending.length > 1 ? msg("处理 ({count})", { count: chat.pending.length }) : msg("处理")}</span>
        </button>
      )}
      {(busy || !!task?.draft || !!(task?.draftImages?.length) || tab.queuedPrompts.length > 0) &&
        group !== "queued" && (
          <button
            type="button"
            className={queue ? actionActive : action}
            onClick={() => setQueue(!queue)}
          >
            {queue ? (
              <IconChevronUp size={12} />
            ) : busy ? (
              <IconPlus size={12} />
            ) : (
              <IconList size={12} />
            )}
            <span>{queue ? msg("收起") : busy ? msg("追加消息") : msg("查看队列")}</span>
          </button>
        )}
      {busy && (
        <button
          type="button"
          className={dangerAction}
          disabled={chat.interruptRequested}
          onClick={() => void stop(tab.id)}
        >
          <IconStop size={10} />
          <span>{msg("停止")}</span>
        </button>
      )}
      {!busy && (
        <button type="button" className={action} onClick={() => selectTab(tab.id)}>
          <IconSideChat size={12} />
          <span>{msg("查看会话")}</span>
        </button>
      )}
      {group === "unread" && (
        <button type="button" className={action} onClick={() => onReview(turn?.key)}>
          <IconFileDiff size={12} />
          <span>{msg("审查")}</span>
        </button>
      )}
      {(group === "error" || group === "unread") && (
        <button
          type="button"
          className={action}
          onClick={() => (group === "error" ? ignoreTaskError(tab.id) : markTaskRead(tab.id))}
        >
          {group === "unread" ? <IconCheck size={12} /> : <IconX size={11.5} />}
          <span>{msg("忽略")}</span>
        </button>
      )}
    </>
  );

  const contextMeta = (
    <>
      {group === "pending" && (
        <>
          <span aria-hidden="true" className="select-none text-subtle/60">·</span>
          <span className="tabular-nums text-muted">
            {msg("已运行 {duration}", { duration: duration(now - taskTime(tab, "running")) })}
          </span>
        </>
      )}
      {group === "running" && inactive >= 600000 && (
        <span className="inline-flex items-center gap-1 rounded-md bg-warn-soft/75 px-1.5 py-px font-medium text-warn">
          {msg("已有 {minutes} 分钟无新活动", { minutes: Math.floor(inactive / 60000) })}
        </span>
      )}
      {tab.queuedPrompts.length > 0 && (
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-md bg-hover px-1.5 py-px font-medium text-muted transition-colors hover:bg-active hover:text-ink"
          onClick={() => setQueue(true)}
        >
          {msg("排队 {count} 条", { count: tab.queuedPrompts.length })}
        </button>
      )}
      {group === "unread" && results && results.length > 1 && (
        <span className="rounded-md bg-ok-soft/75 px-1.5 py-px font-medium text-ok">
          {msg("{count} 轮未读", { count: results.length })}
        </span>
      )}
      {group === "unread" && Boolean(files?.length) && (
        <>
          <span aria-hidden="true" className="select-none text-subtle/60">·</span>
          <ChangeStats files={files} />
        </>
      )}
    </>
  );

  const detailsAndQueue = (
    <>
      <Disclosure>
        {show && hasDetails && (
          <div className="task-detail-box mt-2.5 space-y-2.5 rounded-[10px] border border-line/75 px-3.5 py-2.5 text-ui-sm text-muted">
            {group === "unread" && (
              <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-ui [&_.prose-chat]:leading-[1.6]">
                <MarkdownNavigationProvider
                  value={{ tabId: tab.id, cwd: tab.cwd, sessionId: tab.chat.sessionId }}
                >
                  <Markdown text={sanitizeTruncatedMarkdown(text)} />
                </MarkdownNavigationProvider>
              </div>
            )}
            {prompt && (
              <p className="line-clamp-3 border-l-2 border-line-default pl-2.5 text-ui-xs leading-[1.55] text-muted">
                {prompt}
              </p>
            )}
            <TaskStepsList steps={steps} />
            {group === "unread" &&
              results
                ?.slice(0, -1)
                .reverse()
                .map((r, i) => (
                  <div key={i} className="space-y-1.5 border-t border-line/70 pt-2">
                    <div className="[&_.prose-chat]:max-w-none [&_.prose-chat]:text-ui-sm [&_.prose-chat]:leading-[1.55]">
                      <MarkdownNavigationProvider
                        value={{ tabId: tab.id, cwd: tab.cwd, sessionId: tab.chat.sessionId }}
                      >
                        <Markdown text={sanitizeTruncatedMarkdown(r.summary)} />
                      </MarkdownNavigationProvider>
                    </div>
                    <button
                      type="button"
                      className={action}
                      onClick={() => onReview(turns?.find((t) => t.turnIndex === r.turnIndex)?.key)}
                    >
                      <IconFileDiff size={12} />
                      <span>{msg("审查")}</span>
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
      </Disclosure>
      <Disclosure>
        {editQueue && <Queue tab={tab} busy={busy} append={queue} />}
      </Disclosure>
    </>
  );

  return (
    <article
      id={"task-" + tab.id}
      tabIndex={-1}
      data-status={group}
      data-bound={bound ? "true" : undefined}
      data-compact={compact ? "true" : undefined}
      className={`task-card group/task relative rounded-[14px] text-ui focus:outline-none ${
        compact ? compactTaskPadding : detailed ? "px-4 py-3.5" : "px-4 pb-2.5 pt-3"
      }`}
    >
      {compact ? (
        <div className="flex items-start gap-2.5">
          <AgentTile harness={tab.harness} compact tone={group} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => selectTab(tab.id)}
                title={title}
                className="min-w-0 truncate text-left text-[13.5px] font-semibold leading-[1.35] tracking-[-0.012em] text-ink-strong transition-colors hover:underline decoration-line-strong underline-offset-[3px]"
              >
                {title}
              </button>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {tab.queuedPrompts.length > 0 && (
                  <button
                    type="button"
                    className="rounded-full bg-hover px-1.5 py-[2px] text-[10.5px] font-medium leading-none text-muted transition-colors hover:bg-active hover:text-ink"
                    onClick={() => setQueue(true)}
                  >
                    {msg("排队 {count} 条", { count: tab.queuedPrompts.length })}
                  </button>
                )}
                {group === "unread" && <ChangeStats files={files} />}
                <StatusTimeBadge
                  group={group}
                  time={time}
                  tooltip={
                    group === "running"
                      ? msg("上次活动 · {time}", { time: relativeTime(lastActivityAt, now) })
                      : group === "pending"
                        ? msg("已运行 {duration}", { duration: duration(now - taskTime(tab, "running")) })
                        : undefined
                  }
                />
              </div>
            </div>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <ProjectBadge
                cwd={projectCwd}
                name={projectDisplayName}
                spaceName={spaceName}
                title={location + " · " + harnessLabel(tab.harness)}
                compact
                refreshTick={avatarRefreshTick}
                className="max-w-[34%]"
              />
              <span aria-hidden="true" className="select-none text-ui-xs text-subtle/60">·</span>
              <button
                type="button"
                title={group === "unread" ? summaryHeadline(text) : text}
                className={`group/status inline-flex min-w-[90px] flex-1 items-center gap-1 rounded-md py-0.5 text-left text-ui-xs transition-colors hover:text-ink ${
                  group === "error" ? "text-danger" : group === "unread" ? "text-ink/80" : "text-muted"
                }`}
                onClick={() => setExpanded(!show)}
                aria-expanded={show}
              >
                <span className={show && group !== "unread" ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate"}>
                  {group === "unread" ? (show ? msg("本轮摘要") : summaryHeadline(text)) : text}
                </span>
                <IconChevronDown
                  size={12}
                  className={`shrink-0 text-subtle transition-transform duration-150 motion-reduce:transition-none group-hover/status:text-muted ${
                    show ? "rotate-180" : ""
                  }`}
                />
              </button>
              <div className="task-card-actions -mr-1.5 ml-auto flex shrink-0 flex-wrap items-center justify-end gap-0.5">
                {actionButtons}
              </div>
            </div>
            {group === "error" && task?.progress && (
              <p className={`mt-1 text-ui-xs text-subtle ${show ? "break-all" : "truncate"}`} title={task.progress}>
                {msg("中断前 · {progress}", { progress: task.progress })}
              </p>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs empty:hidden">
              {group === "running" && inactive >= 600000 && (
                <span className="inline-flex items-center gap-1 rounded-md bg-warn-soft/75 px-1.5 py-px font-medium text-warn">
                  {msg("已有 {minutes} 分钟无新活动", { minutes: Math.floor(inactive / 60000) })}
                </span>
              )}
              {group === "unread" && results && results.length > 1 && (
                <span className="rounded-md bg-ok-soft/75 px-1.5 py-px font-medium text-ok">
                  {msg("{count} 轮未读", { count: results.length })}
                </span>
              )}
            </div>
            {detailsAndQueue}
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-3">
            <AgentTile harness={tab.harness} tone={group} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => selectTab(tab.id)}
                  title={title}
                  className="min-w-0 truncate text-left text-[14px] font-semibold leading-[1.35] tracking-[-0.015em] text-ink-strong transition-colors hover:underline decoration-line-strong underline-offset-[3px]"
                >
                  {title}
                </button>
                <StatusTimeBadge
                  group={group}
                  time={time}
                  tooltip={
                    group === "running"
                      ? msg("上次活动 · {time}", { time: relativeTime(lastActivityAt, now) })
                      : undefined
                  }
                />
              </div>
              <div className="mt-0.5">
                <button
                  type="button"
                  title={group === "unread" ? summaryHeadline(text) : text}
                  className={`group/status -ml-1.5 inline-flex max-w-full items-start gap-1.5 rounded-md px-1.5 py-0.5 text-left text-ui-sm leading-[1.45] transition-colors hover:bg-hover/65 hover:text-ink ${
                    group === "error" ? "text-danger" : group === "unread" ? "text-ink/85" : "text-muted"
                  }`}
                  onClick={() => setExpanded(!show)}
                  aria-expanded={show}
                >
                  <span className={show && group !== "unread" ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate"}>
                    {group === "unread" ? (show ? msg("本轮摘要") : summaryHeadline(text)) : text}
                  </span>
                  <IconChevronDown
                    size={12.5}
                    className={`mt-[3px] shrink-0 text-subtle transition-transform duration-150 motion-reduce:transition-none group-hover/status:text-muted ${
                      show ? "rotate-180" : ""
                    }`}
                  />
                </button>
                {group === "error" && task?.progress && (
                  <p className={`mt-0.5 text-ui-xs text-subtle ${show ? "break-all" : "truncate"}`} title={task.progress}>
                    {msg("中断前 · {progress}", { progress: task.progress })}
                  </p>
                )}
              </div>
            </div>
          </div>
          <div className="task-card-footer mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-12">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs">
              <ProjectBadge
                cwd={projectCwd}
                name={projectDisplayName}
                spaceName={spaceName}
                title={location + " · " + harnessLabel(tab.harness)}
                refreshTick={avatarRefreshTick}
              />
              <span aria-hidden="true" className="task-harness-meta select-none text-subtle/60">·</span>
              <span className="task-harness-meta truncate text-subtle">{harnessLabel(tab.harness)}</span>
              {contextMeta}
            </div>
            <div className="task-card-actions -mr-1.5 ml-auto flex shrink-0 flex-wrap items-center justify-end gap-0.5">
              {actionButtons}
            </div>
          </div>
          <div className="task-card-indent pl-12">{detailsAndQueue}</div>
        </>
      )}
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
        const unavailableImage = att.kind === "image" && (!att.data || !att.mediaType);
        return (
          <div
            key={att.id}
            title={unavailableImage ? msg("无法读取队列图片，请重新添加后再发送") : (att.path ?? att.name)}
            className={`inline-flex max-w-[220px] min-w-0 items-center gap-1.5 rounded-md border bg-canvas px-2 py-1 text-ui-xs ${
              unavailableImage ? "border-warn/50 text-warn" : "border-line text-muted"
            }`}
          >
            <QueueAttachmentKindIcon kind={att.kind} size={13} />
            <span className={`min-w-0 truncate ${unavailableImage ? "text-warn" : "text-ink/90"}`}>
              {att.name}
            </span>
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
  const [editing, setEditing] = useQueueEdit(tab.id);
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [editDragOver, setEditDragOver] = useState(false);
  const [preview, setPreview] = useState<{ items: MediaPreviewItem[]; index: number } | null>(null);
  const draftDropRef = useRef<HTMLDivElement>(null);
  const editDropRef = useRef<HTMLDivElement>(null);
  const editAreaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editFileInputRef = useRef<HTMLInputElement>(null);
  const attachEditFilesRef = useRef<(files: Iterable<string | File>) => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!editing) setEditDragOver(false);
  }, [editing]);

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
      setEditDragOver(false);
      return;
    }
    const el = editDropRef.current;
    if (!el) return;
    const onNativeDrop = (event: Event) => {
      const paths = (event as CustomEvent<{ paths?: string[] }>).detail?.paths;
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

  useEffect(() => {
    const el = draftDropRef.current;
    if (!el) return;
    const onDrag = (event: Event) => setDragOver((event as CustomEvent<{ dragging: boolean }>).detail.dragging);
    el.addEventListener(QUEUED_EDIT_DRAG_EVENT, onDrag);
    return () => {
      el.removeEventListener(QUEUED_EDIT_DRAG_EVENT, onDrag);
      clearQueuedEditDragTarget(el);
    };
  }, []);

  return (
    <div
      ref={draftDropRef}
      data-task-queue-drop={tab.id}
      data-file-drop={fileDropZoneTone(dragOver, supportsImages)}
      onDrop={fileDropHandler(attachDraftFiles)}
      className="task-detail-box file-drop-zone file-drop-bordered mt-2.5 w-full space-y-2 rounded-[10px] border border-line/80 p-2.5 transition-colors"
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
      {missingQueueImage(resolveQueuedItemAttachments(tab.task, 0)) ? (
        <div className="text-ui-xs text-warn">{msg("无法读取队列图片，请重新添加后再发送")}</div>
      ) : tab.queueHold === "uncertain" ? (
        <div className="text-ui-xs text-warn">{msg("发送结果未确认，请检查会话后再重发")}</div>
      ) : tab.queueHold === "restored" ? (
        <div className="text-ui-xs text-muted">{msg("队列已恢复，确认后可继续执行")}</div>
      ) : null}
      {tab.queuedPrompts.map((prompt, i) => {
        const rowId = tab.task?.queuedIds?.[i];
        const itemAttachments = resolveQueuedItemAttachments(tab.task, i);
        const isEditing = editing
          ? editing.id && rowId
            ? editing.id === rowId
            : editing.index === i && editing.original === prompt
          : false;
        const displayedAttachments = isEditing && editing ? editing.attachments : itemAttachments;
        return (
          <div
            key={rowId ?? i}
            ref={isEditing ? editDropRef : undefined}
            data-queued-edit-drop={isEditing ? tab.id : undefined}
            data-file-drop={fileDropZoneTone(isEditing && editDragOver, supportsImages || supportsFiles)}
            onDrop={isEditing ? fileDropHandler(attachEditFiles) : undefined}
            className="file-drop-zone file-drop-bordered space-y-1.5 rounded-lg transition-colors"
          >
            <div className="flex items-center gap-1.5">
              <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-hover text-[11px] font-medium tabular-nums text-muted">
                {i + 1}
              </span>
              {isEditing && editing ? (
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
                    className={action + " !size-[30px] !p-0"}
                  >
                    <IconPaperclip size={14} />
                  </button>
                  <button
                    type="button"
                    className={action}
                    onClick={() => {
                      setEditing(undefined);
                      setEditDragOver(false);
                    }}
                  >
                    {msg("取消")}
                  </button>
                  <button
                    type="button"
                    className={primary}
                    disabled={!editing.value.trim() && editing.attachments.length === 0}
                    onClick={() => {
                      updateQueuedPrompt(i, editing.value, tab.id, undefined, editing.attachments, editing.id ?? rowId);
                      setEditing(undefined);
                      setEditDragOver(false);
                    }}
                  >
                    {msg("保存")}
                  </button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-ui-sm text-ink/90">
                    {prompt || formatQueuedAttachmentSummary(itemAttachments)}
                  </span>
                  <button
                    type="button"
                    className={action}
                    disabled={isEditingAny}
                    onClick={() => {
                      setEditing({
                        index: i,
                        original: prompt,
                        id: rowId,
                        value: prompt,
                        attachments: itemAttachments.slice(),
                        token: Symbol(),
                      });
                    }}
                  >
                    {msg("编辑")}
                  </button>
                  <button
                    type="button"
                    className={dangerAction}
                    onClick={() => {
                      removeQueuedPrompt(i, tab.id, rowId);
                      const removingEditedRow = editing
                        ? editing.id && rowId
                          ? editing.id === rowId
                          : editing.index === i
                        : false;
                      if (removingEditedRow) {
                        setEditing(undefined);
                        setEditDragOver(false);
                      }
                    }}
                  >
                    {msg("删除")}
                  </button>
                </>
              )}
            </div>
            {displayedAttachments.length > 0 && (
              <div className="ml-6">
                <QueueAttachmentStrip
                  attachments={displayedAttachments}
                  onPreview={(items, idx) => setPreview({ items, index: idx })}
                  onRemove={
                    isEditing
                      ? (id) =>
                          setEditing((prev) =>
                            prev
                              ? { ...prev, attachments: reindexAttachments(prev.attachments.filter((att) => att.id !== id)) }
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
          <div className="flex items-end gap-1.5">
            <textarea
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label={msg("追加消息")}
              placeholder={supportsImages ? msg("输入后续指令，支持粘贴、拖拽或添加图片…") : msg("输入后续指令…")}
              className={field + " min-h-[34px] flex-1 resize-none py-[7px] text-ui-sm"}
              rows={1}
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
              className="inline-flex size-[34px] shrink-0 items-center justify-center rounded-[9px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
            >
              <IconImage size={15} />
            </button>
            <button
              type="button"
              className="inline-flex h-[34px] shrink-0 items-center justify-center gap-1 rounded-[9px] bg-accent px-3 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-88 disabled:opacity-40"
              disabled={!draft.trim() && draftImages.length === 0}
              onClick={submitDraft}
            >
              {msg("加入排队")}
            </button>
          </div>
        </div>
      )}
      {!busy && tab.queuedPrompts.length > 0 && (
        <div className="flex justify-end pt-0.5">
          <button
            type="button"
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
    <pre className="select-text whitespace-pre-wrap break-all rounded-xl border border-line bg-code-block p-3.5 text-code-sm leading-relaxed">
      {output.truncated && "…\n"}
      {output.text || (output.loading ? msg("正在读取…") : msg("暂无输出"))}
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
      <header className="mb-3.5 flex items-center gap-3">
        <span className="flex flex-1 items-center gap-2 break-all text-[14px] font-semibold text-ink-strong">
          <AgentIcon id={tab.harness} />
          <span>
            {harnessLabel(tab.harness)} · {title}
          </span>
        </span>
        <button type="button" className={iconButton} onClick={close} aria-label={msg("关闭")}>
          <IconX size={16} />
        </button>
      </header>
      {"shell" in dialog ? (
        <CommandLog tab={tab} shell={dialog.shell} />
      ) : (
        <>
          <details className="mb-4 space-y-2 whitespace-pre-wrap break-words rounded-xl border border-line bg-surface/60 px-3.5 py-2.5 text-ui-sm text-muted">
            <summary className="cursor-pointer font-medium text-ink">{msg("查看上下文")}</summary>
            {prompt && <p>{msg("你 · {prompt}", { prompt })}</p>}
            {reply && (
              <p>
                {harnessLabel(tab.harness)} · {reply}
              </p>
            )}
            <TaskStepsList steps={steps} />
          </details>
          <PermissionDock tab={tab} task />
        </>
      )}
    </dialog>
  );
}

function ChangeStats({ files }: { files?: TurnFile[] }) {
  if (!files?.length) return null;
  const hasLineCounts = files.every((f) => f.additions !== null && f.deletions !== null);
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-ui-xs tabular-nums text-muted">
      <IconFileDiff size={11.5} className="shrink-0 text-subtle" />
      <span>{msg("{count} 个文件", { count: files.length })}</span>
      {hasLineCounts && (
        <span className="inline-flex items-center gap-1 font-mono text-[11px]">
          <span className="change-add">+{files.reduce((n, f) => n + f.additions!, 0)}</span>
          <span className="change-del">−{files.reduce((n, f) => n + f.deletions!, 0)}</span>
        </span>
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
    <div className="mt-1.5 divide-y divide-line/60 overflow-hidden rounded-[9px] border border-line/80 bg-canvas/75">
      {files.map((f) => {
        const path = f.workspaceRelPath || f.path;
        const formatted = formatDisplayPath(path);
        return (
          <div
            key={path}
            className="group/file flex items-center gap-1 px-2.5 py-1.5 transition-colors hover:bg-hover/70"
          >
            <button
              type="button"
              onClick={() => onOpenReviewFile(path)}
              title={msg("在 Review 中查看 {path}", { path })}
              className="flex min-w-0 flex-1 items-center gap-2 text-left text-ui-xs"
            >
              <FileTypeBadge fileName={formatted.fileName} />
              <span className="shrink-0 font-medium text-ink">{formatted.fileName}</span>
              {f.status === "added" && (
                <span className="shrink-0 rounded bg-ok-soft px-1 py-px font-mono text-[10px] font-semibold text-ok">
                  A
                </span>
              )}
              {f.status === "deleted" && (
                <span className="shrink-0 rounded bg-danger-soft px-1 py-px font-mono text-[10px] font-semibold text-danger">
                  D
                </span>
              )}
              {f.status === "renamed" && (
                <span className="shrink-0 rounded bg-warn-soft px-1 py-px font-mono text-[10px] font-semibold text-warn">
                  R
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-subtle">
                {formatted.compactDir || path}
              </span>
              {f.isBinary ? (
                <span className="shrink-0 text-code-sm text-subtle">{msg("二进制")}</span>
              ) : (
                (f.additions !== null || f.deletions !== null) && (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums">
                    {f.additions !== null && <span className="change-add">+{f.additions}</span>}
                    {f.additions !== null && f.deletions !== null && " "}
                    {f.deletions !== null && <span className="change-del">−{f.deletions}</span>}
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
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted opacity-65 transition-all hover:bg-active hover:text-ink group-hover/file:opacity-100 focus-visible:opacity-100"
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
  projectCwd,
  projectDisplayName,
  spaceName,
  location,
  unread,
  avatarRefreshTick,
  open,
  onReview,
}: {
  row: CompletedTask;
  liveTab?: TabState;
  title: string;
  projectCwd: string;
  projectDisplayName: string;
  spaceName?: string;
  location: string;
  unread: boolean;
  avatarRefreshTick: number;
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
  const formattedTime = date.toLocaleString(uiLanguage(), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

  const actionButtons = (
    <>
      <button type="button" className={action} onClick={open}>
        <IconSideChat size={12} />
        <span>{msg("查看会话")}</span>
      </button>
      <button type="button" className={action} onClick={() => onReview(turn?.key)}>
        <IconFileDiff size={12} />
        <span>{msg("审查")}</span>
      </button>
    </>
  );

  const detailsPanel = (
    <Disclosure>
      {show && (
        <div className="task-detail-box mt-2.5 space-y-2.5 rounded-[10px] border border-line/75 px-3.5 py-2.5">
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
            <p className="whitespace-pre-wrap break-words border-l-2 border-line-default pl-2.5 text-ui-xs leading-[1.55] text-muted">
              {row.result.prompt}
            </p>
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
    </Disclosure>
  );

  return (
    <article
      data-compact={compact ? "true" : undefined}
      className={`task-card relative rounded-[14px] text-ui ${
        compact ? compactTaskPadding : density === "detailed" ? "px-4 py-3.5" : "px-4 pb-2.5 pt-3"
      }`}
    >
      {compact ? (
        <div className="flex items-start gap-2.5">
          <AgentTile harness={row.harness} compact tone="completed" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={open}
                className="min-w-0 truncate text-left text-[13.5px] font-semibold leading-[1.35] tracking-[-0.012em] text-ink-strong transition-colors hover:underline decoration-line-strong underline-offset-[3px]"
                title={title}
              >
                {title}
              </button>
              {unread && (
                <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px text-[10.5px] font-medium text-blue">
                  {msg("未读")}
                </span>
              )}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <ChangeStats files={turn?.files} />
                <time
                  className="inline-flex shrink-0 items-center gap-1.5 text-ui-xs tabular-nums text-muted"
                  title={date.toLocaleString(uiLanguage())}
                >
                  <IconCheckCircle size={12} className="shrink-0 text-ok/85" />
                  <span>{formattedTime}</span>
                </time>
              </div>
            </div>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <ProjectBadge
                cwd={projectCwd}
                name={projectDisplayName}
                spaceName={spaceName}
                title={location + " · " + harnessLabel(row.harness)}
                compact
                refreshTick={avatarRefreshTick}
                className="max-w-[34%]"
              />
              <span aria-hidden="true" className="select-none text-ui-xs text-subtle/60">·</span>
              <button
                type="button"
                className="group/status inline-flex min-w-[90px] flex-1 items-center gap-1 rounded-md py-0.5 text-left text-ui-xs text-ink/80 transition-colors hover:text-ink"
                onClick={() => setExpanded(!show)}
                aria-expanded={show}
                title={headline}
              >
                <span className="truncate">{show ? msg("完成摘要") : headline}</span>
                <IconChevronDown
                  size={12}
                  className={`shrink-0 text-subtle transition-transform duration-150 motion-reduce:transition-none group-hover/status:text-muted ${
                    show ? "rotate-180" : ""
                  }`}
                />
              </button>
              <div className="task-card-actions -mr-1.5 ml-auto flex shrink-0 items-center gap-0.5">
                {actionButtons}
              </div>
            </div>
            {detailsPanel}
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-3">
            <AgentTile harness={row.harness} tone="completed" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={open}
                  className="min-w-0 truncate text-left text-[14px] font-semibold leading-[1.35] tracking-[-0.015em] text-ink-strong transition-colors hover:underline decoration-line-strong underline-offset-[3px]"
                  title={title}
                >
                  {title}
                </button>
                {unread && (
                  <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px text-[10.5px] font-medium text-blue">
                    {msg("未读")}
                  </span>
                )}
                <time
                  className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-ui-xs tabular-nums text-muted"
                  title={date.toLocaleString(uiLanguage())}
                >
                  <IconCheckCircle size={12.5} className="shrink-0 text-ok/85" />
                  <span>{formattedTime}</span>
                </time>
              </div>
              <div className="mt-0.5">
                <button
                  type="button"
                  className="group/status -ml-1.5 inline-flex max-w-full items-start gap-1.5 rounded-md px-1.5 py-0.5 text-left text-ui-sm leading-[1.45] text-ink/85 transition-colors hover:bg-hover/65 hover:text-ink"
                  onClick={() => setExpanded(!show)}
                  aria-expanded={show}
                  title={headline}
                >
                  <span className="line-clamp-1 break-all">{show ? msg("完成摘要") : headline}</span>
                  <IconChevronDown
                    size={12.5}
                    className={`mt-[3px] shrink-0 text-subtle transition-transform duration-150 motion-reduce:transition-none group-hover/status:text-muted ${
                      show ? "rotate-180" : ""
                    }`}
                  />
                </button>
              </div>
            </div>
          </div>
          <div className="task-card-footer mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-12">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs">
              <ProjectBadge
                cwd={projectCwd}
                name={projectDisplayName}
                spaceName={spaceName}
                title={row.cwd}
                refreshTick={avatarRefreshTick}
              />
              <span aria-hidden="true" className="task-harness-meta select-none text-subtle/60">·</span>
              <span className="task-harness-meta truncate text-subtle">{harnessLabel(row.harness)}</span>
              {Boolean(turn?.files?.length) && (
                <>
                  <span aria-hidden="true" className="select-none text-subtle/60">·</span>
                  <ChangeStats files={turn?.files} />
                </>
              )}
            </div>
            <div className="task-card-actions -mr-1.5 ml-auto flex shrink-0 items-center gap-0.5">
              {actionButtons}
            </div>
          </div>
          <div className="task-card-indent pl-12">{detailsPanel}</div>
        </>
      )}
    </article>
  );
}
