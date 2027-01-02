import { memo, useState } from "react";
import { canRunWorker, useApp } from "../app-store";
import { attachmentDisplayLabel, attachmentsToUserImages } from "../chat/composer-model";
import type { UserImage } from "../chat/types";
import { harnessLabel, type HarnessId } from "../harness";
import { msg, useUiLanguage } from "../locale";
import { useReviewStore } from "../review/store";
import { Alert } from "../ui/Alert";
import {
  HarnessIcon,
  IconAlertCircle,
  IconArrowLeft,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconImage,
  IconRouter,
  IconSparkles,
  IconTarget,
} from "../ui/Icons";
import { UserImageLightbox } from "../ui/MediaPreview";
import { ScheduleEditor, ruleLabel, scheduleDate, type ScheduleSeed } from "../ui/ScheduleEditor";
import { scheduleRuntime } from "../ui/ScheduleRuntimePicker";
import { findSummary, findTab, openReference, resolveWorkerSelection, sameTarget, workspaces } from "./catalog";
import { sendRouter } from "./controller";
import { configure, loadOlder, updateRequest, useRouter, type DispatchProposal, type Exchange, type Job, type Reference } from "./ledger";
import { RouterMarkdown } from "./RouterMarkdown";
import { decideProposal, describeError } from "./tools";
import { isAllStoppedBatch, summarizeBatchJobs } from "./ui-state";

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
  "ml-auto w-fit max-w-[86%] select-text whitespace-pre-wrap rounded-[16px] bg-user-bubble px-3.5 py-2 text-[length:var(--prose-size)] leading-[1.6] text-user-bubble-ink [overflow-wrap:anywhere]";
const prose = "select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

export function AgentIcon({ id, size = 15, className = "shrink-0" }: { id: HarnessId; size?: number; className?: string }) {
  return <HarnessIcon id={id} size={size} className={className} />;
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

export function isReferenceAvailable(
  target: Reference | undefined,
  state: Pick<ReturnType<typeof useApp.getState>, "booted" | "tabs" | "sessions"> & {
    sessionsLoaded?: Partial<Record<HarnessId, boolean>>;
  },
): boolean {
  if (!target || !state.booted) return true;
  if (
    findTab(target, state as ReturnType<typeof useApp.getState>) ||
    findSummary(target, state as ReturnType<typeof useApp.getState>)
  ) {
    return true;
  }
  if (state.sessionsLoaded && state.sessionsLoaded[target.harness] !== true) {
    return true;
  }
  return false;
}

export function useReferenceAvailable(target?: Reference): boolean {
  return useApp((state) => isReferenceAvailable(target, state));
}

function SessionLink({ target }: { target: Reference }) {
  useUiLanguage();
  const title = useReferenceTitle(target);
  const available = useReferenceAvailable(target);
  return (
    <button
      type="button"
      className={
        available
          ? "mx-0.5 inline-flex max-w-[min(100%,16em)] items-center gap-1 rounded-md bg-blue-soft px-1.5 py-[1px] align-middle text-ui-sm font-medium text-blue transition-colors hover:bg-blue-soft/80 hover:underline"
          : "mx-0.5 inline-flex max-w-[min(100%,16em)] items-center gap-1 rounded-md bg-surface px-1.5 py-[1px] align-middle text-ui-sm text-muted line-through decoration-muted/60 transition-colors hover:bg-hover"
      }
      title={
        (available ? (title || msg("查看会话")) : msg("暂时找不到原会话，可能已被移除")) +
        " · " +
        where(target)
      }
      onClick={() => void openReference(target)}
    >
      {available ? <AgentIcon id={target.harness} size={13} /> : <IconAlertCircle size={12} className="shrink-0" />}
      <span className="truncate">{title || msg("查看会话")}</span>
    </button>
  );
}

function SessionRow({ target }: { target: Reference }) {
  useUiLanguage();
  const title = useReferenceTitle(target);
  const available = useReferenceAvailable(target);
  return (
    <span className="group/row flex items-center gap-0.5 rounded-lg transition-colors hover:bg-hover">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left"
        title={
          (available ? (title || msg("查看会话")) : msg("暂时找不到原会话，可能已被移除")) +
          " · " +
          where(target)
        }
        onClick={() => void openReference(target)}
      >
        {available ? (
          <AgentIcon id={target.harness} size={14} />
        ) : (
          <IconAlertCircle size={13} className="shrink-0 text-muted" />
        )}
        <span className={`min-w-0 flex-1 truncate font-medium ${available ? "text-ink" : "text-muted line-through decoration-muted/60"}`}>
          {title || msg("查看会话")}
        </span>
        <span className="max-w-[38%] shrink-0 truncate text-ui-xs text-muted">
          {available ? projectName(target.cwd) : msg("原会话已移除")}
        </span>
      </button>
      {available && (
        <TargetButton target={target} className="mr-1 opacity-75 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100" />
      )}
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
          if (!target) {
            return standalone ? (
              <span className="my-1.5 flex items-center gap-2 rounded-xl border border-dashed border-line bg-surface/50 px-3 py-2 text-ui-xs text-muted">
                <IconAlertCircle size={13} className="shrink-0" />
                <span>{msg("引用已失效")}</span>
              </span>
            ) : (
              <span className="mx-0.5 inline-flex items-center gap-1 rounded-md bg-surface px-1.5 py-[1px] align-middle text-ui-xs text-muted">
                <IconAlertCircle size={11} className="shrink-0" />
                <span>{msg("引用已失效")}</span>
              </span>
            );
          }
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

function JobStatusGlyph({ status }: { status: Job["status"] }) {
  if (status === "error") {
    return <IconAlertCircle size={12} className="shrink-0 text-danger" aria-hidden="true" />;
  }
  if (status === "running") {
    return <span className="spinner !h-[10px] !w-[10px] shrink-0 !border-blue !border-t-transparent" aria-hidden="true" />;
  }
  if (status === "pending") {
    return <span className="pulse-dot size-1.5 shrink-0 rounded-full bg-warn" aria-hidden="true" />;
  }
  if (status === "queued") {
    return <span className="size-2 shrink-0 rounded-full border-[1.5px] border-blue/75" aria-hidden="true" />;
  }
  if (status === "waiting") {
    return <span className="size-2 shrink-0 rounded-full border-[1.5px] border-muted/75" aria-hidden="true" />;
  }
  const color = status === "done" ? "bg-ok" : "bg-subtle";
  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} aria-hidden="true" />;
}

function JobRow({ job, detail }: { job: Job; detail: boolean }) {
  useUiLanguage();
  const turn = useReviewStore((s) =>
    s.turnsBySession[job.nativeId ?? job.tabId ?? ""]?.find((t) => t.turnIndex === job.turnIndex && t.status === "done"),
  );
  const title = useReferenceTitle(job);
  const available = useReferenceAvailable(job);
  const removed = job.status === "removed";
  const isError = job.status === "error";
  const tone =
    job.status === "done"
      ? "text-ok"
      : isError
        ? "text-danger"
        : job.status === "pending"
          ? "text-warn"
          : job.status === "running"
            ? "text-blue"
            : job.status === "queued"
              ? "text-blue/80"
              : "text-muted";
  const agent = (
    <>
      <AgentIcon id={job.harness} size={13} className="inline-block align-[-2px]" /> {harnessLabel(job.harness)}
    </>
  );
  return (
    <div className={`px-3.5 py-3 transition-colors hover:bg-surface/40 ${isError ? "bg-danger-soft/20" : ""}`}>
      <div className="flex items-center gap-2">
        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
          <JobStatusGlyph status={job.status} />
        </span>
        {removed ? (
          <span className="min-w-0 flex-1 truncate text-muted">{job.title === "原会话已移除" ? msg("原会话已移除") : job.title}</span>
        ) : (
          <button
            type="button"
            className={`min-w-0 flex-1 truncate text-left font-medium hover:underline ${
              available ? "text-ink" : "text-muted line-through decoration-muted/60"
            }`}
            title={
              (available ? (title || job.title) : msg("暂时找不到原会话，可能已被移除")) +
              " · " +
              where(job)
            }
            onClick={() => void openReference(job)}
          >
            {title}
          </button>
        )}
        {!detail && !removed && (
          <span className="max-w-[34%] shrink-0 truncate text-ui-xs text-muted" title={where(job)}>
            {projectName(job.cwd)} · {agent}
          </span>
        )}
        {!!job.imageCount && !removed && (
          <span className="inline-flex shrink-0 items-center gap-1 text-ui-xs text-muted"
            title={imageLabel(job.imageCount)} aria-label={imageLabel(job.imageCount)}>
            <IconImage size={13} />{job.imageCount}
          </span>
        )}
        <span className={"shrink-0 whitespace-nowrap text-ui-xs font-medium " + tone}>{jobStatusLabel(job.status)}</span>
        {detail && !removed && available && (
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
      <div className="ml-5 empty:hidden">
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
          isError ? (
            detail ? (
              <Alert variant="accent" tone="danger" compact role="alert" className={prose + " mt-2.5"}>
                {job.result}
              </Alert>
            ) : (
              <p className="mt-1.5 line-clamp-2 text-ui-xs text-danger">
                <span>{job.result}</span>
              </p>
            )
          ) : (
            <div className={detail ? "mt-2.5 border-t border-line/70 pt-2.5" : "router-result-preview mt-1.5 text-ui-sm text-muted"}>
              <RouterMarkdown text={job.result} />
            </div>
          )
        )}
        {!removed && available && turn && turn.files.length > 0 && (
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
  const summary = summarizeBatchJobs(row.jobs);
  return (
    <article className="router-batch-card overflow-hidden rounded-xl text-ui">
      {!detail && (
        <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-surface/75 py-2 pl-3.5 pr-2 text-ui-xs text-muted">
          <IconRouter size={14} className="shrink-0 text-ink/80" />
          <span className="shrink-0 font-medium text-ink">
            {summary.total > 1 ? msg("已派发 {count} 项", { count: summary.total }) : msg("已派发")}
          </span>
          {summary.total > 1 && (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
              {summary.done > 0 && (
                <span className={summary.done === summary.total ? "text-ok" : "text-muted"}>
                  {msg("已返回 {count}", { count: summary.done })}
                </span>
              )}
              {summary.pending > 0 && (
                <span className="font-medium text-warn">
                  {msg("待处理")} {summary.pending}
                </span>
              )}
              {summary.error > 0 && (
                <span className="font-medium text-danger">
                  {msg("异常")} {summary.error}
                </span>
              )}
              {summary.running > 0 && (
                <span className="text-blue">
                  {msg("运行中")} {summary.running}
                </span>
              )}
              {summary.queued > 0 && (
                <span className="text-muted">
                  {msg("排队中")} {summary.queued}
                </span>
              )}
              {isAllStoppedBatch(summary) && (
                <span className="text-muted">
                  {msg("已中断")} {summary.stopped}
                </span>
              )}
              <span aria-hidden="true" className="hidden h-1 w-12 overflow-hidden rounded-full bg-active sm:inline-flex">
                {summary.donePct > 0 && <span className="h-full bg-ok transition-[width] duration-300" style={{ width: `${summary.donePct}%` }} />}
                {summary.errorPct > 0 && <span className="h-full bg-danger transition-[width] duration-300" style={{ width: `${summary.errorPct}%` }} />}
                {summary.pendingPct > 0 && <span className="h-full bg-warn transition-[width] duration-300" style={{ width: `${summary.pendingPct}%` }} />}
                {summary.runningPct > 0 && <span className="h-full bg-blue transition-[width] duration-300" style={{ width: `${summary.runningPct}%` }} />}
              </span>
            </span>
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
      <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line-default" />
      <h3 className="min-w-0 truncate text-ui font-semibold text-ink">{msg("任务汇报")}</h3>
      <time className="shrink-0 whitespace-nowrap text-ui-xs tabular-nums text-muted">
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
        onClick={() => void sendRouter("请帮我总结这次派发「" + (row.prompt.slice(0, 64) || (row.images?.length ? imageLabel(row.images.length) : "")) + "」", row)}
      >
        <IconSparkles size={13} />
        {msg("帮我总结")}
      </button>
    </>
  );
}

function imageLabel(count: number) {
  return count === 1 ? msg("已附带 1 张图片") : msg("已附带 {count} 张图片", { count });
}

const ImageStrip = memo(function ImageStrip({ images, align = "end" }: { images: UserImage[]; align?: "start" | "end" }) {
  useUiLanguage();
  const [preview, setPreview] = useState<number>();
  if (!images.length) return null;
  return (
    <div className={`flex max-w-full flex-wrap ${align === "start" ? "justify-start" : "justify-end"} gap-2`}>
      {images.map((image, index) => (
        <button type="button" key={image.id} title={msg("点击查看大图")} onClick={() => setPreview(index)}
          className="relative cursor-zoom-in rounded-xl focus-visible:outline-blue" aria-label={msg("图片 {index}", { index: index + 1 })}>
          <img src={`data:${image.mediaType};base64,${image.data}`} alt={msg("图片 {index}", { index: index + 1 })}
            className="continuous-media h-24 w-32 rounded-xl border border-line bg-user-bubble object-contain" />
          {images.length > 1 && <span aria-hidden="true" className="absolute bottom-1 right-1 rounded-full bg-black/70 px-1.5 text-ui-xs text-white">{index + 1}</span>}
        </button>
      ))}
      {preview !== undefined && <UserImageLightbox images={images} index={preview}
        onChangeIndex={setPreview} onClose={() => setPreview(undefined)} />}
    </div>
  );
});

function imageDeliveryLabel(row: Exchange) {
  if (row.imageDelivery === "sent") return msg("已发给 Router");
  if (!row.finished) return msg("正在发给 Router");
  return row.imageDelivery === "sending" ? msg("发送结果未确认") : msg("未发给 Router");
}

function RequestMessage({ row }: { row: Exchange }) {
  return (
    <div className="flex flex-col items-end gap-1.5">
      {!!row.images?.length && (
        <>
          <ImageStrip images={row.images} />
          <span role="status" className="text-ui-xs text-muted">
            {imageLabel(row.images.length)} · {imageDeliveryLabel(row)}
          </span>
        </>
      )}
      {!!row.scheduledAttachmentCount && (
        <span className="text-ui-xs text-muted">
          {msg("{count} 个定时附件，未发给 Router", { count: row.scheduledAttachmentCount })}
        </span>
      )}
      {row.prompt && <p className={bubble}>{row.prompt}</p>}
    </div>
  );
}

export function Report({ row }: { row: Exchange }) {
  return (
    <div className="mx-auto max-w-[780px] space-y-5">
      <RequestMessage row={row} />
      <Batch row={row} detail />
    </div>
  );
}

function ScheduleProposal({ id, proposal }: { id: string; proposal: DispatchProposal }) {
  const { target, message, schedule, attachments } = proposal;
  const busy = useRouter(s => !!s.busy);
  const [seed, setSeed] = useState<ScheduleSeed>();
  if (!schedule) return null;
  const review = () => {
    const state = useApp.getState();
    try {
      if (!workspaces(state).some(w => w.cwd === target.cwd)) throw new Error(msg("工作区已失效，请重新选择"));
      if (!canRunWorker(state, target.harness)) throw new Error(msg("指定的 Agent 不可用，请检查其运行环境"));
      const selection = resolveWorkerSelection(state, target.harness, proposal.model, proposal.effort);
      setSeed({ title: target.title, cwd: target.cwd, message, rule: schedule, attachments,
        runtime: scheduleRuntime(target.harness, target.cwd, undefined, selection) });
      useRouter.setState({ issue: undefined });
    } catch (error) {
      useRouter.setState({ issue: describeError(error) });
    }
  };
  const dismiss = (savedTitle?: string) => updateRequest(id, row => {
    const remaining = row.proposals?.filter(p => p.target.id !== target.id);
    return { ...row, proposals: remaining?.length ? remaining : undefined,
      scheduledTitles: savedTitle ? [...(row.scheduledTitles ?? []), savedTitle] : row.scheduledTitles };
  });
  return (
    <div className="router-proposal-card space-y-2 rounded-xl p-3.5 text-ui">
      <div className="flex flex-wrap items-center gap-1.5 text-ui-sm font-medium">
        <IconClock size={14} />
        {msg("定时消息")} · {schedule.frequency === "once" ? scheduleDate(schedule.at) : ruleLabel(schedule)}
      </div>
      <div className="flex items-center gap-1.5 text-ui-xs text-muted" title={where(target)}>
        <AgentIcon id={target.harness} size={13} />
        <span className="shrink-0 text-ink">{harnessLabel(target.harness)}</span>
        <span className="truncate">{[target.cwd, proposal.model, proposal.effort].filter(Boolean).join(" · ")}</span>
      </div>
      <p className={prose + " max-h-48 overflow-y-auto border-l-2 border-blue/50 pl-3 leading-relaxed"}>{message}</p>
      {!!attachments?.length && <ImageStrip images={attachmentsToUserImages(attachments)} align="start" />}
      {!!attachments?.length && <p className="truncate text-ui-sm text-muted">{attachments.map(attachmentDisplayLabel).join(" · ")}</p>}
      <div className="flex items-center justify-end gap-1.5 pt-1">
        <button type="button" disabled={busy} className={action} onClick={() => dismiss()}>{msg("取消")}</button>
        <button type="button" disabled={busy} className={primary} onClick={review}>{msg("查看并确认")}</button>
      </div>
      {seed && <ScheduleEditor seed={seed} close={() => setSeed(undefined)} onSaved={input => dismiss(input.title)} />}
    </div>
  );
}

function ProposalItem({ proposal }: { proposal: DispatchProposal }) {
  const { target, message, create } = proposal;
  const title = useReferenceTitle(target);
  return (
    <li className="py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ui-xs text-muted" title={title + " · " + where(target)}>
        <span className="shrink-0 font-medium">{create ? msg("新建会话") : msg("发送到")}</span>
        <AgentIcon id={target.harness} size={13} />
        <span className="min-w-0 truncate font-medium text-ink">{title}</span>
        <span>{projectName(target.cwd)} · {harnessLabel(target.harness)}</span>
      </div>
      <p className={prose + " mt-2 max-h-48 overflow-y-auto rounded-r-lg border-l-2 border-blue/50 bg-canvas/80 py-2 pl-3 pr-2.5 text-ui leading-relaxed text-ink"}>{message}</p>
    </li>
  );
}

function Proposal({ id, proposals, images }: { id: string; proposals: DispatchProposal[]; images?: UserImage[] }) {
  useUiLanguage();
  const busy = useRouter((s) => !!s.busy);
  if (proposals.some(p => p.schedule)) {
    return proposals.map(p => <ScheduleProposal key={p.target.id} id={id} proposal={p} />);
  }
  return (
    <div className="router-proposal-card rounded-xl p-3.5 text-ui">
      {!!images?.length && (
        <p className="mb-2 flex items-center gap-1 text-ui-xs text-muted">
          <IconImage size={13} />{msg("每个目标将收到本轮的全部图片（{count} 张）", { count: images.length })}
        </p>
      )}
      <ul className="divide-y divide-line">
        {proposals.map(proposal => <ProposalItem key={proposal.target.id} proposal={proposal} />)}
      </ul>
      <div className="mt-3 flex items-center justify-end gap-1.5">
        <button type="button" disabled={busy} className={action + " px-3 py-1.5"} onClick={() => decideProposal(id, false)}>
          {msg("取消")}
        </button>
        <button type="button" disabled={busy} className={primary} onClick={() => decideProposal(id, true)}>
          {proposals.length > 1
            ? msg("确认派发 {count} 项", { count: proposals.length })
            : proposals[0].create ? msg("新建并发送") : msg("确认发送")}
        </button>
      </div>
    </div>
  );
}

async function openOriginalReport(id: string) {
  if (useRouter.getState().entries.some((e) => e.id === id)) {
    useRouter.setState({ report: id });
    return;
  }
  while (useRouter.getState().hasMore) {
    const loaded = await loadOlder();
    if (!loaded) break;
    if (useRouter.getState().entries.some((e) => e.id === id)) {
      useRouter.setState({ report: id });
      return;
    }
  }
  useApp.getState().showToast(msg("引用已失效"), "warn");
}

export const ConversationRow = memo(function ConversationRow({ row }: { row: Exchange }) {
  const lang = useUiLanguage();
  return (
    <div className="space-y-3">
      <RequestMessage row={row} />
      {(row.answer || row.error || row.jobs.length > 0 || !!row.proposals?.length || !!row.scheduledTitles?.length) && (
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
        <Alert variant="accent" tone="danger" compact role="alert" className="break-all">
          {row.error === "上次对话已中断" ? msg("上次对话已中断") : row.error}
        </Alert>
      )}
      {row.summaryOf && (
        <div>
          <button type="button" className={action + " -ml-2"} onClick={() => void openOriginalReport(row.summaryOf!)}>
            {msg("查看原始汇报")}
            <IconChevronRight size={12} />
          </button>
        </div>
      )}
      {!!row.proposals?.length && <Proposal id={row.id} proposals={row.proposals} images={row.images} />}
      {!!row.scheduledTitles?.length && (
        <button type="button" className={action + " max-w-full"} onClick={() => useApp.getState().showSchedules()}>
          <IconClock size={13} />
          <span className="truncate">{msg("已添加到定时消息")} · {row.scheduledTitles.join("、")}</span>
          <IconChevronRight size={12} />
        </button>
      )}
      {row.jobs.length > 0 && <Batch row={row} />}
    </div>
  );
});
