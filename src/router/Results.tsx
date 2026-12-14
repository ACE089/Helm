import { useState } from "react";
import { harnessLabel, type HarnessId } from "../harness";
import { useReviewStore } from "../review/store";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconChevronDown,
  IconChevronRight,
  IconHarnessAntigravity,
  IconHarnessClaude,
  IconHarnessCodex,
  IconSparkles,
  IconTarget,
} from "../ui/Icons";
import { openReference, sameTarget } from "./catalog";
import { sendRouter } from "./controller";
import { configure, jobLabels, useRouter, type Exchange, type Job, type Reference } from "./ledger";
import { decideProposal } from "./tools";

export const action =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50";
export const primary =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-85 disabled:opacity-40";
const bubble =
  "ml-auto w-fit max-w-[86%] select-text whitespace-pre-wrap rounded-2xl border border-line bg-user-bubble px-3.5 py-2 text-user-bubble-ink [overflow-wrap:anywhere]";
const prose = "select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

export function AgentIcon({ id, size = 15, className = "shrink-0" }: { id: HarnessId; size?: number; className?: string }) {
  const Icon = id === "codex" ? IconHarnessCodex : id === "claude" ? IconHarnessClaude : IconHarnessAntigravity;
  return <Icon size={size} className={className} />;
}

const projectName = (cwd: string) => cwd.split("/").filter(Boolean).at(-1) || cwd;
const where = (ref: Reference) => harnessLabel(ref.harness) + " · " + ref.cwd;

function TargetButton({ target, className = "" }: { target: Reference; className?: string }) {
  const bound = useRouter((s) => s.prefs.bound);
  const busy = useRouter((s) => !!s.busy);
  const active = !!bound && sameTarget(target, bound);
  const label = active ? "取消发送目标" : "设为发送目标";
  return (
    <button
      type="button"
      disabled={busy}
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={() => configure({ bound: active ? undefined : target })}
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover disabled:opacity-50 ${active ? "text-blue" : "text-subtle hover:text-ink"} ${className}`}
    >
      <IconTarget size={14} active={active} />
    </button>
  );
}

function SessionLink({ target }: { target: Reference }) {
  return (
    <button
      type="button"
      className="chat-file-link inline-flex max-w-full items-center gap-1 align-bottom"
      title={where(target)}
      onClick={() => void openReference(target)}
    >
      <AgentIcon id={target.harness} size={13} />
      <span className="truncate">{target.title || "查看会话"}</span>
    </button>
  );
}

function SessionRow({ target }: { target: Reference }) {
  return (
    <li className="flex items-center rounded-lg transition-colors hover:bg-hover">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
        title={where(target)}
        onClick={() => void openReference(target)}
      >
        <AgentIcon id={target.harness} />
        <span className="min-w-0 flex-1 truncate">{target.title || "查看会话"}</span>
        <span className="max-w-[40%] shrink-0 truncate text-xs text-muted">{projectName(target.cwd)}</span>
      </button>
      <TargetButton target={target} className="mr-1" />
    </li>
  );
}

const reference = /(\[\[session:[^\]\n]+\]\])/g;
const referenceLine = /^\s*(?:[-*•·]|\d+[.、)])?\s*\[\[session:([^\]\n]+)\]\]\s*[，,。.；;、]?\s*$/;
type Block = { text: string } | { ids: string[] };

function blocksOf(answer: string) {
  const blocks: Block[] = [];
  for (const line of answer.split("\n")) {
    const id = referenceLine.exec(line)?.[1];
    const last = blocks.at(-1);
    if (id) {
      if (last && "ids" in last) last.ids.push(id);
      else blocks.push({ ids: [id] });
    } else if (last && "text" in last) last.text += "\n" + line;
    else blocks.push({ text: line });
  }
  return blocks;
}

function Answer({ row }: { row: Exchange }) {
  const [open, setOpen] = useState(false);
  const links = [...row.refs, ...row.jobs.filter((j) => j.status !== "removed")];
  const find = (id: string) => links.find((r) => r.id === id);
  const blocks = blocksOf(row.answer);
  const listed = blocks.flatMap((block) => ("ids" in block ? block.ids : []));
  const cited = (ref: Reference) => row.answer.includes("[[session:" + ref.id + "]]");
  const related = row.refs
    .filter((ref) => !listed.includes(ref.id) && !row.jobs.some((job) => sameTarget(ref, job)))
    .sort((a, b) => Number(cited(b)) - Number(cited(a)));
  const stale = <span className="text-muted">引用已失效</span>;
  return (
    <>
      {blocks.map((block, i) => {
        if ("ids" in block)
          return (
            <ul key={i} className="-mx-2">
              {block.ids.map((id, n) => {
                const ref = find(id);
                return ref ? (
                  <SessionRow key={n} target={ref} />
                ) : (
                  <li key={n} className="px-2 py-1.5 text-xs">
                    {stale}
                  </li>
                );
              })}
            </ul>
          );
        const text = block.text.trim();
        return (
          text && (
            <p key={i} className={prose}>
              {text.split(reference).map((part, n) => {
                if (n % 2 === 0) return part;
                const ref = find(part.slice(10, -2));
                return ref ? <SessionLink key={n} target={ref} /> : <span key={n}>{stale}</span>;
              })}
            </p>
          )
        );
      })}
      {(related.length > 0 || !!row.incompleteHistory) && (
        <div className="flex flex-wrap items-center gap-x-3 text-xs">
          {related.length > 0 && (
            <button type="button" className={action + " -ml-2"} aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
              相关会话 {related.length}
            </button>
          )}
          {!!row.incompleteHistory && (
            <span className="inline-flex items-center gap-1 py-1 text-subtle" title="结果只覆盖能读取到的内容">
              <IconAlertCircle size={12} />
              {row.incompleteHistory} 个会话未能读取完整历史
            </span>
          )}
        </div>
      )}
      {open && related.length > 0 && (
        <ul className="-mx-2 !mt-0">
          {related.map((ref) => (
            <SessionRow key={ref.id} target={ref} />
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
  const turn = useReviewStore((s) =>
    s.turnsBySession[job.nativeId ?? job.tabId ?? ""]?.find((t) => t.turnIndex === job.turnIndex && t.status === "done"),
  );
  const removed = job.status === "removed";
  const tone = job.status === "error" ? "text-danger" : job.status === "pending" ? "text-warn" : "text-muted";
  const agent = (
    <>
      <AgentIcon id={job.harness} size={13} className="inline-block align-[-2px]" /> {harnessLabel(job.harness)}
    </>
  );
  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className={"h-2 w-2 shrink-0 rounded-full bg-current " + dots[job.status]} />
        {removed ? (
          <span className="min-w-0 truncate text-muted">{job.title}</span>
        ) : (
          <button
            type="button"
            className="min-w-0 truncate text-left font-medium hover:underline"
            title={where(job)}
            onClick={() => void openReference(job)}
          >
            {job.title}
          </button>
        )}
        {!detail && !removed && (
          <span className="max-w-[45%] shrink-0 truncate text-xs text-muted">
            {projectName(job.cwd)} · {agent}
          </span>
        )}
        <span className={"ml-auto shrink-0 text-xs " + tone}>{jobLabels[job.status]}</span>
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
      <div className="ml-4 empty:hidden">
        {detail && !removed && (
          <p className="mt-0.5 select-text break-all text-xs text-muted">
            {job.cwd} · {agent}
            {job.turnIndex != null && " · 第 " + (job.turnIndex + 1) + " 轮"}
          </p>
        )}
        {detail && job.message && (
          <p className={prose + " mt-2 border-l-2 border-line pl-3 text-xs text-muted"}>{job.message}</p>
        )}
        {job.result && (
          <p className={prose + (detail ? " mt-2" : " mt-1 line-clamp-2 text-xs text-muted")}>{job.result}</p>
        )}
        {!removed && turn && turn.files.length > 0 && (
          <button type="button" className={action + " -ml-2 mt-1"} onClick={() => void openReference(job, turn.key)}>
            Review · {turn.files.length} 个文件
          </button>
        )}
      </div>
    </div>
  );
}

function Batch({ row, detail = false }: { row: Exchange; detail?: boolean }) {
  const done = row.jobs.filter((j) => j.status === "done").length;
  return (
    <article className="overflow-hidden rounded-xl border border-line text-[13px]">
      {!detail && (
        <header className="-mb-1 flex items-center gap-2 pl-3 pr-1.5 pt-1.5 text-xs text-muted">
          <span className="flex-1">
            {row.jobs.length > 1 ? `已派发 ${row.jobs.length} 项 · 已返回 ${done}` : "已派发"}
          </span>
          <button type="button" className={action} onClick={() => useRouter.setState({ report: row.id })}>
            查看汇报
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
  const busy = useRouter((s) => !!s.busy);
  const available = row.jobs.some((j) => j.endedAt && j.status !== "removed");
  return (
    <>
      <button type="button" className={action} onClick={() => useRouter.setState({ report: undefined })}>
        <IconArrowLeft size={14} />
        返回
      </button>
      <h3 className="text-[13px] font-medium">任务汇报</h3>
      <time className="text-xs tabular-nums text-muted">
        {new Date(row.at).toLocaleString("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })}
      </time>
      <button
        type="button"
        className={action + " ml-auto"}
        disabled={!available || busy}
        title="把这次派发的结果交给 Router 模型总结"
        onClick={() => void sendRouter("请帮我总结这次派发「" + row.prompt.slice(0, 64) + "」", row)}
      >
        <IconSparkles size={13} />
        帮我总结
      </button>
    </>
  );
}

export function Report({ row }: { row: Exchange }) {
  return (
    <>
      <p className={bubble}>{row.prompt}</p>
      <Batch row={row} detail />
    </>
  );
}

function Proposal({ row }: { row: Exchange }) {
  const busy = useRouter((s) => !!s.busy);
  const { target, message, create } = row.proposal!;
  return (
    <div className="rounded-xl border border-line p-3 text-[13px]">
      <div className="flex items-center gap-1.5 text-xs text-muted" title={where(target)}>
        <span className="shrink-0">{create ? "新建会话" : "发送到"}</span>
        <AgentIcon id={target.harness} size={13} />
        <span className="min-w-0 truncate text-ink">{create ? harnessLabel(target.harness) : target.title}</span>
        <span className="shrink-0">· {projectName(target.cwd)}</span>
      </div>
      <p className={prose + " mt-2 border-l-2 border-line-strong pl-3"}>{message}</p>
      <div className="mt-3 flex justify-end gap-1.5">
        <button type="button" disabled={busy} className={action + " px-3 py-1.5"} onClick={() => decideProposal(row.id, false)}>
          取消
        </button>
        <button type="button" disabled={busy} className={primary} onClick={() => decideProposal(row.id, true)}>
          {create ? "新建并发送" : "确认发送"}
        </button>
      </div>
    </div>
  );
}

export function ConversationRow({ row }: { row: Exchange }) {
  return (
    <div className="space-y-2.5">
      <p className={bubble}>{row.prompt}</p>
      <Answer row={row} />
      {row.error && (
        <p className="flex items-start gap-1.5 break-all text-xs text-danger">
          <IconAlertCircle size={13} className="mt-[3px]" />
          {row.error}
        </p>
      )}
      {row.summaryOf && (
        <div>
          <button type="button" className={action + " -ml-2"} onClick={() => useRouter.setState({ report: row.summaryOf })}>
            查看原始汇报
            <IconChevronRight size={12} />
          </button>
        </div>
      )}
      {row.proposal && <Proposal row={row} />}
      {row.jobs.length > 0 && <Batch row={row} />}
    </div>
  );
}
