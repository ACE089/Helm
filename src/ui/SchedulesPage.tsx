import { useState, type ReactNode } from "react";
import { useApp } from "../app-store";
import { attachmentDisplayLabel } from "../chat/composer-model";
import { harnessLabel } from "../harness";
import { msg, useUiLanguage } from "../locale";
import { dueAt, isSessionSchedule, type ScheduledMessage, type ScheduleRun } from "../schedule";
import {
  deleteSchedule,
  isScheduleTargetAvailable,
  loadSchedules,
  openScheduledChat,
  openScheduledTarget,
  pauseSchedule,
  resolveScheduleTargetTitle,
  scheduleWaitLabel,
  useSchedules,
} from "../scheduled-messages";
import {
  HarnessIcon, IconArrowLeft, IconArrowRight, IconClock, IconFileDiff,
  IconGitBranch, IconGitCommit, IconHistory, IconPaperclip, IconPause, IconPlay, IconPlus, IconSearch, IconSideChat, IconTrash, IconX,
} from "./Icons";
import { ScheduleEditor, ruleLabel, scheduleDate, type ScheduleSeed } from "./ScheduleEditor";
import { SelectionThumb } from "./SelectionMotion";
import { projectFolderName } from "./WorkspacePicker";
import { useNow } from "./use-now";

function Action({ label, children, onClick, active }: {
  label: string; children: ReactNode; onClick: () => void; active?: boolean;
}) {
  return (
    <button type="button" title={label} aria-label={label} aria-pressed={active} onClick={onClick}
      className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink aria-pressed:text-blue">
      {children}
    </button>
  );
}

function examples(): (ScheduleSeed & { icon: ReactNode })[] {
  return [
    { title: msg("工作日晨报"), icon: <IconGitCommit size={20} className="text-blue" />,
      message: msg("总结上一个工作日以来的提交，按功能归类，标出需要我关注的改动。"),
      rule: { frequency: "weekly", weekdays: [1, 2, 3, 4, 5], time: "09:00" } },
    { title: msg("每周代码审查"), icon: <IconFileDiff size={19} className="text-ok" />,
      message: msg("审查过去一周的改动，按风险排序，列出相关文件、潜在问题和建议补充的测试。"),
      rule: { frequency: "weekly", weekdays: [5], time: "16:00" } },
    { title: msg("每月更新日志"), icon: <IconGitBranch size={19} className="text-warn" />,
      message: msg("整理上个月的提交，按新功能、改进和修复分类，起草一份面向用户的更新日志。"),
      rule: { frequency: "monthly", day: 1, time: "10:00" } },
  ];
}

export function scheduleGroup(plan: ScheduledMessage) {
  return plan.runs[0]?.status === "running" ? "running" : plan.status;
}

export function runLabel(run: ScheduleRun) {
  if (run.issue === "attachment") return msg("附件不可用");
  if (run.issue === "uncertain") return msg("发送结果未确认");
  switch (run.status) {
    case "running": return msg("运行中");
    case "completed": return msg("已完成");
    case "interrupted": return msg("已中断");
    case "failed": return msg("失败");
  }
}

function RunRow({ run }: { run: ScheduleRun }) {
  const liveTab = useApp(s => {
    if (run.sessionId) {
      const bySession = Object.values(s.tabs).find(
        item => item.harness === run.harness && item.cwd === run.cwd && item.chat.sessionId === run.sessionId,
      );
      if (bySession) return bySession;
    }
    if (run.tabId) {
      const byTab = s.tabs[run.tabId];
      if (
        byTab &&
        byTab.harness === run.harness &&
        byTab.cwd === run.cwd &&
        (!run.sessionId || byTab.chat.sessionId === run.sessionId)
      ) {
        return byTab;
      }
    }
    return undefined;
  });
  const pending = run.status === "running" && Boolean(liveTab?.chat.pending.length);
  const canOpen = Boolean(liveTab) || !!run.sessionId;
  return (
    <li>
      <button type="button" disabled={!canOpen} onClick={() => void openScheduledChat(run)}
        className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-ui-sm enabled:hover:bg-hover">
        <HarnessIcon id={run.harness} size={14} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="tabular-nums">{scheduleDate(run.at)}</span>
            <span className="text-muted">{harnessLabel(run.harness)} · {projectFolderName(run.cwd)}</span>
            <span className={run.status === "failed" ? "text-danger" : pending ? "text-warn" : "text-muted"}>
              {pending && run.status === "running" ? msg("待处理") : runLabel(run)}
            </span>
          </div>
          {run.error && <p className="mt-1 break-words text-danger">{run.error}</p>}
        </div>
        {canOpen && <span className="flex items-center gap-1 text-muted">{msg("打开会话")}<IconArrowRight size={13} /></span>}
      </button>
    </li>
  );
}

function ScheduleRow({ plan, now, edit }: { plan: ScheduledMessage; now: number; edit: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const sessionTargeted = isSessionSchedule(plan);
  const targetTitle = useApp(s => (sessionTargeted ? resolveScheduleTargetTitle(plan, s) : ""));
  const targetAvailable = useApp(s => (sessionTargeted ? isScheduleTargetAvailable(plan, s) : true));
  const paused = plan.status === "paused";
  const next = dueAt(plan);
  const last = plan.runs[0];
  const running = last?.status === "running";
  const waiting = useApp(() => next !== null && next <= now
    ? scheduleWaitLabel(plan, useSchedules.getState().plans) : null);
  const liveStatus = useApp(s => {
    if (!running) return null;
    const tab = s.tabs[last.tabId];
    if (tab?.chat.pending.length) return msg("等待你确认权限");
    if (tab?.restoring || tab?.chat.acp?.replay || (tab?.task?.restored && tab.chat.status !== "running")) {
      return msg("正在恢复原会话");
    }
    return null;
  });
  const when = waiting ?? (next !== null ? msg("下次发送：{time}", { time: scheduleDate(next) })
    : paused ? msg("已暂停") : last && scheduleDate(last.at));
  return (
    <article className="py-1">
      <div className="flex items-center gap-1 rounded-xl pr-1 transition-colors hover:bg-hover/60">
        <button type="button" onClick={edit} title={msg("编辑定时消息")}
          className="flex min-w-0 flex-1 items-center gap-3 px-2 py-3 text-left">
          <span className={`flex size-9 shrink-0 items-center justify-center rounded-xl ${paused ? "bg-hover text-muted" : "bg-blue-soft text-blue"}`}>
            <HarnessIcon id={plan.runtime.harness} size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-[14px] font-medium">{plan.title}</h3>
              {last && (running || last.status !== "completed" || plan.status === "completed") &&
                <span title={last.error} className={`shrink-0 text-ui-sm ${running ? "text-blue" : last.status === "completed" ? "text-ok" : "text-danger"}`}>{liveStatus ?? runLabel(last)}</span>}
            </div>
            <div className="mt-0.5 truncate text-ui-sm text-muted" title={sessionTargeted ? `${targetTitle} · ${plan.cwd}` : plan.cwd}>
              {projectFolderName(plan.cwd)} · {harnessLabel(plan.runtime.harness)}
              {sessionTargeted && ` · ${msg("原会话：{title}", { title: targetTitle })}`}
              {" · "}{ruleLabel(plan.rule)}
            </div>
            {last?.issue === "uncertain" && (
              <div className="mt-0.5 text-ui-sm text-warn">{msg("请检查会话后再决定是否重发")}</div>
            )}
            <div className="mt-0.5 text-ui-sm tabular-nums text-muted @min-[680px]:hidden">{when}</div>
          </div>
          <div className="hidden max-w-[45%] truncate text-ui-sm tabular-nums text-muted @min-[680px]:block">{when}</div>
        </button>
        {sessionTargeted && targetAvailable && (
          <Action label={msg("打开原会话")} onClick={() => void openScheduledTarget(plan)}>
            <IconSideChat size={15} />
          </Action>
        )}
        {plan.status !== "completed" && (
          <Action label={paused ? msg("恢复定时发送") : msg("暂停定时发送")}
            onClick={() => pauseSchedule(plan.id, !paused)}>
            {paused ? <IconPlay size={16} /> : <IconPause size={15} />}
          </Action>
        )}
        <Action label={msg("运行历史")} active={expanded} onClick={() => setExpanded(!expanded)}>
          <IconHistory size={16} />
        </Action>
        <Action label={msg("删除定时消息")} onClick={() => setDeleting(!deleting)}><IconTrash size={15} /></Action>
      </div>
      {deleting && (
        <div className="mx-2 mb-2 flex flex-wrap items-center gap-2 rounded-xl bg-hover px-3 py-2 text-ui-sm">
          <p className="min-w-0 flex-1">
            {sessionTargeted ? msg("删除这条定时消息？原会话会保留。") : msg("删除这条定时消息？已创建的会话会保留。")}
          </p>
          <button type="button" className="rounded-md px-2 py-1 text-muted hover:bg-hover" onClick={() => setDeleting(false)}>{msg("取消")}</button>
          <button type="button" className="rounded-md px-2 py-1 font-medium text-danger hover:bg-hover"
            onClick={() => deleteSchedule(plan.id)}>{msg("确认删除")}</button>
        </div>
      )}
      {expanded && (
        <div className="mb-2 ml-3 space-y-1 border-l border-line pl-4">
          {plan.message && <p className="whitespace-pre-wrap break-words px-2 py-1 text-ui-sm leading-relaxed text-muted">{plan.message}</p>}
          {!!plan.attachments?.length && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 px-2 py-1 text-ui-sm text-muted">
              {plan.attachments.map(item => (
                <span key={item.id} title={item.path || item.name} className="inline-flex min-w-0 items-center gap-1">
                  <IconPaperclip size={12} /><span className="truncate">{attachmentDisplayLabel(item)}</span>
                </span>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1.5 px-2 pt-1 text-ui-sm font-medium"><IconHistory size={13} />{msg("运行历史")}</div>
          {last ? (
            <ul>
              {plan.runs.map((run, index) => (
                <RunRow key={run.id ?? `${run.at}-${run.tabId}-${index}`} run={run} />
              ))}
            </ul>
          ) : (
            <p className="px-2 py-2 text-ui-sm text-muted">{msg("暂无运行记录")}</p>
          )}
        </div>
      )}
    </article>
  );
}

export function SchedulesPage() {
  useUiLanguage();
  const { plans, storageError, ready } = useSchedules();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ReturnType<typeof scheduleGroup> | "all">("all");
  const [editor, setEditor] = useState<{ plan?: ScheduledMessage; seed?: ScheduleSeed }>();
  const now = useNow(plans.length ? 15_000 : null);
  const appTabs = useApp(s => s.tabs);
  const appSessions = useApp(s => s.sessions);
  const appWorkspace = useApp(s => s.workspace);
  const search = query.trim().toLowerCase();
  const shown = plans.filter(plan => (filter === "all" || filter === scheduleGroup(plan)) &&
    [
      plan.title,
      plan.message,
      plan.cwd,
      harnessLabel(plan.runtime.harness),
      resolveScheduleTargetTitle(plan, { tabs: appTabs, sessions: appSessions, workspace: appWorkspace }),
    ].some(value => value.toLowerCase().includes(search)));
  const groups = [
    ["active", msg("已开启")], ["running", msg("运行中")], ["paused", msg("已暂停")], ["completed", msg("已结束")],
  ] as const;
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <header data-tauri-drag-region className="flex h-12 shrink-0 items-center gap-2 px-3">
        <Action label={msg("返回会话")} onClick={() => useApp.getState().leaveTasks()}><IconArrowLeft /></Action>
        <h1 data-tauri-drag-region className="text-[15px] font-semibold tracking-tight">{msg("定时消息")}</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-10 @max-[500px]:px-3">
        <div className="mx-auto max-w-[828px] pt-[clamp(16px,5vh,56px)]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[22px] font-semibold tracking-tight">{msg("定时发送")}</h2>
            <div className="flex items-center gap-3">
              {plans.length > 0 && (
                <div className="settings-search flex h-8 w-48 items-center gap-2 rounded-xl px-2.5 @max-[540px]:w-32">
                  <IconSearch size={14} className="text-muted" />
                  <input type="text" aria-label={msg("搜索定时消息")} placeholder={msg("搜索定时消息")}
                    className="min-w-0 flex-1 bg-transparent text-ui outline-none" value={query} onChange={e => setQuery(e.target.value)} />
                  {query && <button type="button" aria-label={msg("清除搜索")} className="text-muted hover:text-ink" onClick={() => setQuery("")}><IconX size={13} /></button>}
                </div>
              )}
              <button type="button" onClick={() => setEditor({})} disabled={!ready || storageError}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-accent px-3.5 text-ui font-medium text-accent-ink hover:opacity-90 disabled:opacity-40">
                <IconPlus size={15} />{msg("新建定时消息")}
              </button>
            </div>
          </div>
          <p className="mt-2 text-ui leading-relaxed text-muted">
            {msg("按本机时间自动发送消息。从此处新建会发送到新会话，从聊天创建会发送到原会话。请保持 Helm 运行，错过多次只补发一次。")}
          </p>
          {storageError && (
            <div role="alert" className="mt-6 flex items-center gap-2 text-ui text-danger">
              {msg("无法读写定时消息，已停止自动发送")}
              <button type="button" className="rounded-md px-2 py-1 text-ink hover:bg-hover" onClick={() => loadSchedules()}>{msg("重试")}</button>
            </div>
          )}
          {plans.length > 0 ? (
            <>
              <div className="seg-track mt-6 p-[3px]">
                <SelectionThumb value={filter} />
                {([["all", msg("全部")], ...groups] as const).map(([id, label]) => (
                  <button key={id} type="button" onClick={() => setFilter(id)} aria-pressed={filter === id}
                    className={`h-7 rounded-[7px] px-3 text-ui-sm font-medium ${filter === id ? "seg-thumb" : "text-muted"}`}>{label}</button>
                ))}
              </div>
              {!shown.length && <p className="py-16 text-center text-ui text-muted">{msg("没有匹配的定时消息")}</p>}
              {groups.map(([status, label]) => {
                const items = shown.filter(plan => scheduleGroup(plan) === status);
                if (!items.length) return null;
                if (status === "active") items.sort((a, b) => dueAt(a)! - dueAt(b)!);
                if (status === "running" || status === "completed") items.sort((a, b) => b.cursor - a.cursor);
                return (
                  <section key={status} className="mt-6">
                    <h2 className="mb-1 flex items-center gap-2 px-2 text-ui-sm font-medium text-muted">{label}<span className="tabular-nums text-subtle">{items.length}</span></h2>
                    <div className="divide-y divide-line">
                      {items.map(plan => <ScheduleRow key={plan.id} plan={plan} now={now} edit={() => setEditor({ plan })} />)}
                    </div>
                  </section>
                );
              })}
            </>
          ) : ready && !storageError && (
            <section className="mt-10">
              <h3 className="mb-3 text-ui font-medium text-muted">{msg("从示例开始")}</h3>
              <div className="divide-y divide-line">
                {examples().map(({ icon, ...seed }) => (
                  <button key={seed.title} type="button" onClick={() => setEditor({ seed })}
                    className="group flex w-full items-center gap-4 rounded-xl px-3 py-4 text-left transition-colors hover:bg-hover">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-2">{icon}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="text-[14px] font-medium">{seed.title}</span>
                        <span className="inline-flex items-center gap-1 text-ui-sm text-muted"><IconClock size={12} />{ruleLabel(seed.rule!)}</span>
                      </div>
                      <p className="mt-1 text-ui-sm leading-relaxed text-muted">{seed.message}</p>
                    </div>
                    <IconPlus size={17} className="text-muted group-hover:text-ink" />
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
      {editor && <ScheduleEditor {...editor} close={() => setEditor(undefined)}
        onSaved={() => { setFilter("all"); setQuery(""); }} />}
    </div>
  );
}
