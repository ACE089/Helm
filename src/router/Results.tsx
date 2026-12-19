import { memo, useState } from "react";
import { useApp } from "../app-store";
import { harnessLabel, type HarnessId } from "../harness";
import { msg, useUiLanguage } from "../locale";
import { useReviewStore } from "../review/store";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconChevronDown,
  IconChevronRight,
  IconHarnessAntigravity,
  IconHarnessClaude,
  IconHarnessCodex,
  IconRouter,
  IconSparkles,
  IconTarget,
} from "../ui/Icons";
import { openReference, sameTarget } from "./catalog";
import { sendRouter } from "./controller";
import { configure, useRouter, type Exchange, type Job, type Reference } from "./ledger";
import { RouterMarkdown } from "./RouterMarkdown";
import { decideProposal } from "./tools";

function jobStatusLabel(status: Job["status"]): string {
  switch (status) {
    case "waiting": return msg("等待启动");
    case "queued": return msg("排队中");
    case "running": return msg("运行中");
    case "pending": return msg("待处理");
    case "done": return msg("已返回");
    case "error": return msg("异常");
    case "stopped": return msg("已中断");
    case "cancelled": return msg("已取消");
    case "removed": return msg("会话已移除");
  }
}

export const action =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 py-1 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45";
export const primary =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-85 disabled:opacity-40";
const bubble =
  "ml-auto w-fit max-w-[86%] select-text whitespace-pre-wrap rounded-[18px] rounded-br-[6px] bg-user-bubble px-3.5 py-2 text-[length:var(--prose-size)] leading-[1.6] text-user-bubble-ink [overflow-wrap:anywhere]";
const prose = "select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

export function AgentIcon({ id, size = 15, className = "shrink-0" }: { id: HarnessId; size?: number; className?: string }) {
  const Icon = id === "codex" ? IconHarnessCodex : id === "claude" ? IconHarnessClaude : IconHarnessAntigravity;
  return <Icon size={size} className={className} />;
}

const projectName = (cwd: string) => cwd.split("/").filter(Boolean).at(-1) || cwd;
const where = (ref: Reference) => harnessLabel(ref.harness) + " · " + ref.cwd;

function TargetButton({ target, className = "" }: { target: Reference; className?: string }) {
  useUiLanguage();
  const bound = useRouter((s) => s.prefs.bound);
  const busy = useRouter((s) => !!s.busy);
  const active = !!bound && sameTarget(target, bound);
  const label = active ? msg("取消发送目标") : msg("设为发送目标");
  return (
    <button
      type="button"
      disabled={busy}
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={() => configure({ bound: active ? undefined : target })}
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover disabled:opacity-45 ${active ? "text-blue" : "text-subtle hover:text-ink"} ${className}`}
    >
      <IconTarget size={14} active={active} />
    </button>
  );
}

export function useReferenceTitle(target?: Reference) {
  return useApp(s => target && (s.workspace.sessionAliases[target.nativeId ?? target.tabId ?? ""] || target.title));
}

function SessionLink({ target }: { target: Reference }) {
  useUiLanguage();
  const title = useReferenceTitle(target);
  return (
    <button
      type="button"
      className="mx-0.5 inline-flex max-w-[min(100%,16em)] items-center gap-1 rounded-md bg-blue-soft px-1.5 py-[1px] align-middle text-ui-sm font-medium text-blue transition-colors hover:bg-blue-soft/80 hover:underline"
      title={title + " · " + where(target)}
      onClick={() => void openReference(target)}
    >
      <AgentIcon id={target.harness} size={13} />
      <span className="truncate">{title || msg("查看会话")}</span>
    </button>
  );
}

function SessionRow({ target }: { target: Reference }) {
  useUiLanguage();
  const title = useReferenceTitle(target);
  return (
    <span className="group/row flex items-center gap-0.5 rounded-lg transition-colors hover:bg-hover">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left"
        title={title + " · " + where(target)}
        onClick={() => void openReference(target)}
      >
        <AgentIcon id={target.harness} size={14} />
        <span className="min-w-0 flex-1 truncate font-medium text-ink">{title || msg("查看会话")}</span>
        <span className="max-w-[38%] shrink-0 truncate text-ui-xs text-muted">{projectName(target.cwd)}</span>
      </button>
      <TargetButton target={target} className="mr-1 opacity-75 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100" />
    </span>
  );
}

function Answer({ row }: { row: Exchange }) {
  useUiLanguage();
  const [open, setOpen] = useState(false);
  const links = new Map([...row.refs, ...row.jobs.filter((j) => j.status !== "removed")].map(r => [r.id, r]));
  const listed = new Set(row.answer.split("\n").map(line => line.trim()));
  const related = row.refs.filter((ref) =>
    !listed.has("[[session:" + ref.id + "]]") &&
    !row.jobs.some((job) => sameTarget(ref, job))
  );
  return (
    <>
      {row.answer && (
        <RouterMarkdown text={row.answer} session={(id, standalone) => {
          const target = links.get(id);
          if (!target) return <span className="text-muted">{msg("引用已失效")}</span>;
          return standalone ? (
            <span className="my-1.5 block rounded-xl bg-surface/80 p-1">
              <SessionRow target={target} />
            </span>
          ) : (
            <SessionLink target={target} />
          );
        }} />
      )}
      {(related.length > 0 || !!row.incompleteHistory) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-ui-xs">
          {related.length > 0 && (
            <button type="button" className={action + " -ml-2"} aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
              <span>{msg("相关会话")}</span>
              <span className="min-w-[18px] rounded-md bg-active px-1 text-center text-ui-xs tabular-nums text-muted">{related.length}</span>
            </button>
          )}
          {!!row.incompleteHistory && (
            <span className="inline-flex items-center gap-1 py-1 text-muted" title={msg("结果只覆盖能读取到的内容")}>
              <IconAlertCircle size={12} />
              {msg("{count} 个会话未能读取完整历史", { count: row.incompleteHistory })}
            </span>
          )}
        </div>
      )}
      {open && related.length > 0 && (
        <ul className="mt-1 space-y-0.5 rounded-xl border border-line bg-surface/65 p-1 text-ui">
          {related.map((ref) => (
            <li key={ref.id}><SessionRow target={ref} /></li>
          ))}
        </ul>
      )}
    </>
  );
}

const dots: Record<Job["status"], string> = {
  waiting: "text-subtle",
  queued: "text-subtle",
  running: "pulse-dot text-blue",
  pending: "text-warn",
  done: "text-ok",
  error: "text-danger",
  stopped: "text-subtle",
  cancelled: "text-subtle",
  removed: "text-subtle",
};

function JobRow({ job, detail }: { job: Job; detail: boolean }) {
  useUiLanguage();
  const turn = useReviewStore((s) =>
    s.turnsBySession[job.nativeId ?? job.tabId ?? ""]?.find((t) => t.turnIndex === job.turnIndex && t.status === "done"),
  );
  const title = useReferenceTitle(job);
  const removed = job.status === "removed";
  const tone = job.status === "done" ? "text-ok" : job.status === "error" ? "text-danger" : job.status === "pending" ? "text-warn" : job.status === "running" ? "text-blue" : "text-muted";
  const agent = (
    <>
      <AgentIcon id={job.harness} size={13} className="inline-block align-[-2px]" /> {harnessLabel(job.harness)}
    </>
  );
  return (
    <div className="px-3.5 py-3 transition-colors hover:bg-surface/40">
      <div className="flex items-center gap-2">
        <span className={"size-1.5 shrink-0 rounded-full bg-current " + dots[job.status]} />
        {removed ? (
          <span className="min-w-0 truncate text-muted">{job.title === "原会话已移除" ? msg("原会话已移除") : job.title}</span>
        ) : (
          <button
            type="button"
            className="min-w-0 truncate text-left font-medium text-ink hover:underline"
            title={where(job)}
            onClick={() => void openReference(job)}
          >
            {title}
          </button>
        )}
        {!detail && !removed && (
          <span className="max-w-[36%] shrink-0 truncate text-ui-xs text-muted">
            {projectName(job.cwd)} · {agent}
          </span>
        )}
        <span className={"ml-auto shrink-0 text-ui-xs font-medium " + tone}>{jobStatusLabel(job.status)}</span>
        {detail && !removed && (
          <TargetButton
            target={{
              id: job.id,
              title: job.title,
              cwd: job.cwd,
              nativeId: job.nativeId,
              tabId: job.tabId,
              harness: job.harness,
            }}
          />
        )}
      </div>
      <div className="ml-3.5 empty:hidden">
        {detail && !removed && (
          <p className="mt-1 select-text break-all text-ui-xs text-muted">
            {job.cwd} · {agent}
            {job.turnIndex != null && ` · ${msg("第 {turn} 轮", { turn: job.turnIndex + 1 })}`}
          </p>
        )}
        {detail && job.message && (
          <p className={prose + " mt-2 rounded-r-lg border-l-2 border-line-strong bg-surface/55 py-1.5 pl-3 pr-2.5 text-ui-xs leading-relaxed text-muted"}>{job.message}</p>
        )}
        {job.result && (
          <div className={detail ? "mt-2.5" : "router-result-preview mt-1.5 line-clamp-2 text-ui-sm text-muted"}>
            <RouterMarkdown text={job.result} />
          </div>
        )}
        {!removed && turn && turn.files.length > 0 && (
          <button type="button" className={action + " -ml-2 mt-1.5"} onClick={() => void openReference(job, turn.key)}>
            {msg("Review · {count} 个文件", { count: turn.files.length })}
            <IconChevronRight size={12} />
          </button>
        )}
      </div>
    </div>
  );
}

function Batch({ row, detail = false }: { row: Exchange; detail?: boolean }) {
  useUiLanguage();
  const total = row.jobs.length;
  const done = row.jobs.filter((j) => j.status === "done").length;
  const progress = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <article className="router-batch-card overflow-hidden rounded-xl text-ui">
      {!detail && (
        <header className="flex items-center gap-2 border-b border-line bg-surface/75 py-2 pl-3.5 pr-2 text-ui-xs text-muted">
          <IconRouter size={14} className="text-ink/80" />
          <span className="font-medium text-ink">
            {total > 1 ? msg("已派发 {count} 项", { count: total }) : msg("已派发")}
          </span>
          {total > 1 && (
            <>
              <span className="tabular-nums text-muted">{msg("已返回 {count}", { count: done })}</span>
              <span aria-hidden="true" className="hidden h-1 w-10 overflow-hidden rounded-full bg-active sm:inline-block">
                <span className="block h-full rounded-full bg-ok transition-[width] duration-300" style={{ width: `${progress}%` }} />
              </span>
            </>
          )}
          <span className="flex-1" />
          <button type="button" className={action} onClick={() => useRouter.setState({ report: row.id })}>
            {msg("查看汇报")}
            <IconChevronRight size={12} />
          </button>
        </header>
      )}
      <div className="divide-y divide-line">
        {row.jobs.map((job) => (
          <JobRow key={job.operation} job={job} detail={detail} />
        ))}
      </div>
    </article>
  );
}

export function ReportHeader({ row }: { row: Exchange }) {
  const lang = useUiLanguage();
  const busy = useRouter((s) => !!s.busy);
  const available = row.jobs.some((j) => j.endedAt && j.status !== "removed");
  return (
    <>
      <button type="button" className={action} onClick={() => useRouter.setState({ report: undefined })}>
        <IconArrowLeft size={14} />
        {msg("返回")}
      </button>
      <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-line-default" />
      <h3 className="text-ui font-semibold text-ink">{msg("任务汇报")}</h3>
      <time className="text-ui-xs tabular-nums text-muted">
        {new Date(row.at).toLocaleString(lang, {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </time>
      <button
        type="button"
        className={action + " ml-auto"}
        disabled={!available || busy}
        title={msg("把这次派发的结果交给 Router 模型总结")}
        onClick={() => void sendRouter("请帮我总结这次派发「" + row.prompt.slice(0, 64) + "」", row)}
      >
        <IconSparkles size={13} />
        {msg("帮我总结")}
      </button>
    </>
  );
}

export function Report({ row }: { row: Exchange }) {
  return (
    <div className="mx-auto max-w-[780px] space-y-5">
      <p className={bubble}>{row.prompt}</p>
      <Batch row={row} detail />
    </div>
  );
}

function Proposal({ row }: { row: Exchange }) {
  useUiLanguage();
  const busy = useRouter((s) => !!s.busy);
  const { target, message, create } = row.proposal!;
  const title = useReferenceTitle(target);
  return (
    <div className="router-proposal-card rounded-xl p-3.5 text-ui">
      <div className="flex items-center gap-1.5 text-ui-xs text-muted" title={target.title + " · " + where(target)}>
        <span className="shrink-0 font-medium">{create ? msg("新建会话") : msg("发送到")}</span>
        <AgentIcon id={target.harness} size={13} />
        <span className="min-w-0 truncate font-medium text-ink">{create ? harnessLabel(target.harness) : title}</span>
        <span className="shrink-0">· {projectName(target.cwd)}</span>
      </div>
      <p className={prose + " mt-2.5 rounded-r-lg border-l-2 border-blue/50 bg-canvas/80 py-2 pl-3 pr-2.5 text-ui leading-relaxed text-ink"}>{message}</p>
      <div className="mt-3 flex items-center justify-end gap-1.5">
        <button type="button" disabled={busy} className={action + " px-3 py-1.5"} onClick={() => decideProposal(row.id, false)}>
          {msg("取消")}
        </button>
        <button type="button" disabled={busy} className={primary} onClick={() => decideProposal(row.id, true)}>
          {create ? msg("新建并发送") : msg("确认发送")}
        </button>
      </div>
    </div>
  );
}

export const ConversationRow = memo(function ConversationRow({ row }: { row: Exchange }) {
  const lang = useUiLanguage();
  return (
    <div className="space-y-3">
      <p className={bubble}>{row.prompt}</p>
      {(row.answer || row.error || row.jobs.length > 0 || row.proposal) && (
        <div data-answer className="flex items-center gap-2 pt-2 text-ui-sm text-muted">
          <AgentIcon id={row.harness} size={16} />
          <span className="font-semibold text-ink">{harnessLabel(row.harness)}</span>
          <time className="text-ui-xs tabular-nums text-subtle" title={new Date(row.at).toLocaleString(lang)}>
            {new Date(row.at).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" })}
          </time>
        </div>
      )}
      <Answer row={row} />
      {row.error && (
        <p className="flex items-start gap-1.5 break-all rounded-lg bg-danger-soft/70 px-3 py-2 text-ui-xs text-danger">
          <IconAlertCircle size={13} className="mt-[2px] shrink-0" />
          <span>{row.error === "上次对话已中断" ? msg("上次对话已中断") : row.error}</span>
        </p>
      )}
      {row.summaryOf && (
        <div>
          <button type="button" className={action + " -ml-2"} onClick={() => useRouter.setState({ report: row.summaryOf })}>
            {msg("查看原始汇报")}
            <IconChevronRight size={12} />
          </button>
        </div>
      )}
      {row.proposal && <Proposal row={row} />}
      {row.jobs.length > 0 && <Batch row={row} />}
    </div>
  );
});
