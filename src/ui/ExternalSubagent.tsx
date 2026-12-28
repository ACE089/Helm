import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  collectParentUserImages, matchCachedSubagentImages, prewarmSubagentImageDigests,
} from "../chat/external-subagents";
import {
  computeSubagentDurationMs, formatSubagentDuration, formatSubagentModelEffort,
  subagentStatusLabel, type SubagentRecord,
} from "../chat/subagents";
import type { Item, UserImage } from "../chat/types";
import { harnessLabel, type HarnessId } from "../harness";
import { msg } from "../locale";
import { sanitizeTruncatedMarkdown, summaryHeadline } from "../tasks";
import { HarnessIcon, IconAlertCircle, IconCheck, IconChevronDown, IconChevronRight, IconImage } from "./Icons";
import { Markdown } from "./Markdown";
import { UserImageLightbox } from "./MediaPreview";
import { useNow } from "./use-now";

type Step = NonNullable<SubagentRecord["steps"]>[number];

function toolLabel(tool: string): string {
  switch (tool) {
    case "read_file": return msg("读取文件");
    case "edit_file": return msg("编辑文件");
    case "write_file": return msg("写入文件");
    case "run_command": return msg("执行命令");
    case "list_dir": return msg("浏览目录");
    case "grep_search": return msg("搜索内容");
    case "find_by_name": return msg("查找文件");
    default: return tool;
  }
}

function stepLabel(step: Step) {
  return step.tool ? toolLabel(step.tool) : msg("工具调用");
}

function Status({ record }: { record: SubagentRecord }) {
  const { status } = record;
  const running = status === "running";
  const now = useNow(running ? 1000 : null);
  const duration = formatSubagentDuration(computeSubagentDurationMs({ isRunning: running, nowMs: now, record }));
  const color = status === "failed" ? "text-danger" : status === "interrupted" ? "text-warn" : "text-muted";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 text-ui-xs ${color}`}>
      {status === "running" ? <span className="pulse-dot bg-blue" /> :
        status === "completed" ? <IconCheck size={13} className="text-ok" /> :
        status === "failed" ? <IconAlertCircle size={13} /> : null}
      {subagentStatusLabel(status)}
      {duration && <span className="tabular-nums text-muted">· {duration}</span>}
    </span>
  );
}

export function ExternalSubagentRow({ record, inspect }: { record: SubagentRecord; inspect: () => void }) {
  const model = formatSubagentModelEffort(record.model, record.effort);
  const title = (
    <span className="flex min-w-0 items-center gap-2 text-ui-sm">
      <HarnessIcon id={record.harness ?? "antigravity"} size={17} className="shrink-0" />
      <span className="min-w-0 truncate font-medium text-ink">{record.name}</span>
      {model && <span className="hidden max-w-[35%] truncate text-ui-xs text-muted @[420px]:block">{model}</span>}
      <span className="ml-auto flex"><Status record={record} /></span>
      {record.source === "runner" && <IconChevronRight size={13} className="shrink-0 text-subtle group-hover/external:text-ink" />}
    </span>
  );
  if (record.source === "direct") return <div className="min-w-0 py-1.5">{title}</div>;

  const last = record.steps?.at(-1);
  const preview = summaryHeadline(record.summary || last?.text || "", "") || (last && stepLabel(last));
  return (
    <button type="button" onClick={inspect} aria-label={msg("查看 {name} 会话", { name: record.name })}
      title={[record.name, model].filter(Boolean).join(" · ")}
      className="group/external @container -mx-1.5 min-w-0 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-hover">
      {title}
      {preview && <span className="mt-1 block truncate pl-6 pr-5 text-ui-sm text-muted">{preview}</span>}
    </button>
  );
}

function TaskMessage({
  text,
  imageCount,
  imageDigests,
  parentImages,
  parent,
}: {
  text?: string;
  imageCount?: number;
  imageDigests?: string[];
  parentImages?: readonly UserImage[];
  parent?: HarnessId;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const [resolvedVersion, setResolvedVersion] = useState(0);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const expectedCount = imageCount ?? imageDigests?.length ?? 0;
  const { images, unhashed } = useMemo(
    () => matchCachedSubagentImages(imageDigests, parentImages ?? []),
    [imageDigests, parentImages, resolvedVersion],
  );
  const needsResolve = Boolean(
    imageDigests?.length && images.length < imageDigests.length && unhashed.length > 0,
  );

  useEffect(() => {
    if (!needsResolve) return;
    let cancelled = false;
    void prewarmSubagentImageDigests(unhashed).then(() => {
      if (!cancelled) setResolvedVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [needsResolve, unhashed]);

  useLayoutEffect(() => {
    const node = body.current;
    if (!node || open || !text) {
      if (!text) setLong(false);
      return;
    }
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, text]);

  const missingCount = needsResolve ? 0 : Math.max(0, expectedCount - images.length);
  const missingLabel =
    images.length > 0
      ? missingCount === 1
        ? msg("另有 1 张图片")
        : msg("另有 {count} 张图片", { count: missingCount })
      : missingCount === 1
        ? msg("已附带 1 张图片")
        : msg("已附带 {count} 张图片", { count: missingCount });

  return (
    <div className="mb-5 flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-1.5 text-ui-sm text-muted">
        {parent && <HarnessIcon id={parent} size={14} />}
        {msg("{agent} 委派", { agent: parent ? harnessLabel(parent) : msg("主智能体") })}
      </div>
      {(images.length > 0 || missingCount > 0) && (
        <div className="flex max-w-[92%] flex-wrap items-center justify-end gap-2">
          {images.map((image, idx) => (
            <img
              key={`${idx}-${image.id}`}
              src={`data:${image.mediaType};base64,${image.data}`}
              alt={msg("图片 {index}", { index: idx + 1 })}
              title={msg("双击查看大图")}
              onDoubleClick={() => setPreviewIndex(idx)}
              className="continuous-media max-h-36 max-w-[200px] cursor-zoom-in rounded-[12px] border border-line object-cover transition-opacity hover:opacity-95"
            />
          ))}
          {missingCount > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-[10px] border border-line bg-surface px-2.5 py-1 text-ui-xs text-muted">
              <IconImage size={13} className="shrink-0" />
              <span>{missingLabel}</span>
            </span>
          )}
        </div>
      )}
      {text && (
        <div className="max-w-[92%] rounded-[16px] bg-user-bubble px-3.5 py-2.5 text-ui text-user-bubble-ink">
          <div ref={body} className={`select-text whitespace-pre-wrap leading-[1.65] [overflow-wrap:anywhere] ${open ? "" : "line-clamp-3"}`}>
            {text}
          </div>
          {long && (
            <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
              className="mt-1 flex items-center gap-1 rounded text-ui-xs text-muted hover:text-ink">
              {open ? msg("收起") : msg("展开全文")}
              <IconChevronDown size={12} className={`transition-transform ${open ? "rotate-180" : ""}`} />
            </button>
          )}
        </div>
      )}
      {previewIndex !== null && images.length > 0 && (
        <UserImageLightbox
          images={images}
          index={previewIndex}
          onChangeIndex={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
      )}
    </div>
  );
}

function groupSteps(steps: Step[]) {
  const groups: (Step & { count: number })[] = [];
  for (const step of steps) {
    const prev = groups.at(-1);
    if (step.tool && !step.text && step.status === "completed" &&
        prev?.tool === step.tool && !prev.text && prev.status === "completed") {
      prev.count++;
    } else {
      groups.push({ ...step, count: 1 });
    }
  }
  return groups;
}

function Activity({ record }: { record: SubagentRecord }) {
  const [expanded, setExpanded] = useState<boolean>();
  const steps = (record.steps ?? []).filter(step => !step.text || step.text.trim() !== record.summary?.trim());
  if (!steps.length) return null;
  const failed = steps.filter(step => step.status === "failed").length;
  const running = record.status === "running";
  const groups = groupSteps(steps);
  const open = expanded ?? (!record.summary && (!running || groups.length <= 3));
  const preview = running && expanded === undefined && !open;
  const visible = open ? groups : preview ? groups.slice(-3) : [];
  const counts = new Map<string, number>();
  for (const { tool } of steps) {
    if (tool) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  const totals = [["read_file", msg("读取")], ["edit_file", msg("编辑")], ["run_command", msg("命令")]]
    .filter(([key]) => counts.has(key)).map(([key, name]) => `${name} ${counts.get(key)}`).join(" · ");

  return (
    <div className="mt-2 text-ui-sm text-muted">
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}
        className="-mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover hover:text-ink">
        <IconChevronRight size={13} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <span className="shrink-0">{preview ? msg("最近动态 · 共 {count} 步", { count: steps.length }) : msg("执行过程 · 共 {count} 步", { count: steps.length })}</span>
        {failed > 0 ? <span className="ml-auto truncate text-danger">{msg("{count} 步失败", { count: failed })}</span> :
          <span className="ml-auto truncate text-ui-xs">{totals}</span>}
      </button>
      {visible.length > 0 && (
        <ol className="ml-1.5 mt-1 space-y-1.5 border-l border-line py-1 pl-3">
          {visible.map((step, i) => (
            <li key={step.index ?? `step-${i}`} className="flex min-w-0 items-start gap-2">
              {step.status === "failed" ? <><span className="sr-only">{msg("失败")}</span><IconAlertCircle size={14} className="mt-0.5 shrink-0 text-danger" /></> :
                step.status === "completed" ? <IconCheck size={14} className="mt-0.5 shrink-0" /> :
                <span className={`mx-1 mt-1.5 size-1.5 shrink-0 rounded-full ${running ? "pulse-dot bg-blue" : "bg-muted"}`} />}
              {step.text ? <Markdown text={sanitizeTruncatedMarkdown(step.text)} hideImages /> :
                <span title={step.tool} className={`select-text [overflow-wrap:anywhere] ${step.status === "failed" ? "text-danger" : ""}`}>
                  {stepLabel(step)}{step.count > 1 && <span className="ml-1.5 tabular-nums text-subtle">×{step.count}</span>}
                </span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function ExternalSubagentDetail({ record, records, parent, parentItems }: {
  record: SubagentRecord; records?: Record<string, SubagentRecord>; parent?: HarnessId; parentItems?: readonly Item[];
}) {
  const turns = useMemo(() => {
    if (!records || record.source !== "runner" || !record.sessionId) return [record];
    return Object.values(records)
      .filter(turn => turn.source === "runner" && turn.sessionId === record.sessionId && turn.harness === record.harness)
      .sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0));
  }, [record, records]);
  const parentImages = useMemo(() => collectParentUserImages(parentItems), [parentItems]);
  const selected = useRef<HTMLElement>(null);
  const index = turns.findIndex(turn => turn.id === record.id);
  useLayoutEffect(() => {
    // Earlier turns may arrive with history replay. Later progress must not move the reader.
    if (index < 0) return;
    const frame = requestAnimationFrame(() => selected.current?.scrollIntoView({ block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, [record.id, index]);

  if (record.source === "direct") return <Status record={record} />;
  return (
    <div className="space-y-6">
      {turns.map((turn, i) => (
        <section key={turn.id} ref={i === index ? selected : undefined} className="scroll-mt-4"
          aria-current={i === index && turns.length > 1 ? "step" : undefined}>
          {turns.length > 1 && (
            <div className={`mb-3 flex items-center gap-3 text-ui-xs ${i === index ? "text-ink" : "text-muted"}`}>
              <span className="h-px flex-1 bg-line" />
              {msg("第 {turn} 轮", { turn: i + 1 })}
              <span className="h-px flex-1 bg-line" />
            </div>
          )}
          <ExternalTurn record={turn} parent={parent} parentImages={parentImages} />
        </section>
      ))}
    </div>
  );
}

function ExternalTurn({
  record,
  parent,
  parentImages,
}: {
  record: SubagentRecord;
  parent?: HarnessId;
  parentImages?: readonly UserImage[];
}) {
  const model = formatSubagentModelEffort(record.model, record.effort) || "Antigravity";
  const hasImages = Boolean(record.imageCount || record.imageDigests?.length);
  return (
    <div className="min-w-0 [&_.prose-chat]:text-ui [&_.prose-chat]:leading-[1.7] [&_.prose-chat>:first-child]:mt-0">
      {(record.prompt || hasImages) && (
        <TaskMessage
          text={record.prompt}
          imageCount={record.imageCount}
          imageDigests={record.imageDigests}
          parentImages={parentImages}
          parent={parent}
        />
      )}
      <div className="flex items-center gap-2">
        <HarnessIcon id={record.harness ?? "antigravity"} size={17} className="shrink-0" />
        <span title={model} className="min-w-0 flex-1 truncate text-ui-sm font-medium text-ink">{model}</span>
        <Status record={record} />
      </div>
      <Activity record={record} />
      {record.summary && (
        <div className="mt-3 border-t border-line pt-3">
          <Markdown text={sanitizeTruncatedMarkdown(record.summary)} hideImages />
        </div>
      )}
    </div>
  );
}
