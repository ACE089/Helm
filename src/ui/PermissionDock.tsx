import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TabState } from "../app-store";
import { useApp } from "../app-store";
import type { PermissionRequest } from "../chat/types";
import { diffCounts, lineDiff } from "../chat/tool-summary";
import { IconCheck, IconShieldQuestion, IconX } from "./Icons";
import { Markdown } from "./Markdown";
import { isImeComposing } from "./ime";

const OTHER = "__other__";

interface QuestionOption {
  label: string;
  description?: string;
}

interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

const DESTINATION_LABELS: Record<string, string> = {
  session: "本会话",
  localSettings: "本项目(本地)",
  projectSettings: "本项目",
  userSettings: "全局",
};

const MODE_LABELS: Record<string, string> = {
  default: "询问",
  auto: "自动",
  acceptEdits: "自动编辑",
  plan: "计划",
};

function formatDecisionReason(reason: unknown): string | null {
  if (reason == null) return null;
  if (typeof reason === "string") {
    const trimmed = reason.trim();
    return trimmed || null;
  }
  if (typeof reason === "object") {
    const obj = reason as Record<string, unknown>;
    for (const key of ["reason", "message", "description", "detail"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) {
        return obj[key].trim();
      }
    }
    const parts: string[] = [];
    if (typeof obj.type === "string" && obj.type.trim()) parts.push(obj.type.trim());
    if (typeof obj.rule === "string" && obj.rule.trim()) parts.push(obj.rule.trim());
    if (parts.length > 0) return parts.join(" · ");
    try {
      const json = JSON.stringify(reason);
      return json && json !== "{}" && json !== "[]" ? json : null;
    } catch {
      return null;
    }
  }
  return String(reason);
}

function formatSuggestionLabel(suggestion: unknown, fallbackToolName: string): string {
  if (typeof suggestion === "string") return suggestion.trim() || `允许 ${fallbackToolName}`;
  if (!suggestion || typeof suggestion !== "object") return `允许 ${fallbackToolName}`;

  const obj = suggestion as Record<string, unknown>;
  if (typeof obj.label === "string" && obj.label.trim()) return obj.label.trim();

  const rawDest = typeof obj.destination === "string" ? obj.destination : "";
  const dest = DESTINATION_LABELS[rawDest] ?? (rawDest || "");
  const destSuffix = dest ? ` · ${dest}` : "";

  if (obj.type === "setMode" && typeof obj.mode === "string") {
    const modeName = MODE_LABELS[obj.mode] ?? obj.mode;
    return `切换至${modeName}模式${destSuffix}`;
  }

  if (obj.type === "addDirectories" && Array.isArray(obj.directories) && obj.directories.length > 0) {
    const dirs = obj.directories
      .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      .slice(0, 2)
      .join(", ");
    if (dirs) return `允许访问目录 ${dirs}${destSuffix}`;
  }

  const behaviorPrefix = obj.behavior === "deny" ? "拒绝" : "始终允许";
  if (Array.isArray(obj.rules) && obj.rules.length > 0) {
    const first = obj.rules[0];
    if (first && typeof first === "object") {
      const rule = first as Record<string, unknown>;
      const tool = typeof rule.toolName === "string" && rule.toolName ? rule.toolName : fallbackToolName;
      const content = typeof rule.ruleContent === "string" ? rule.ruleContent.trim() : "";
      const extra = obj.rules.length > 1 ? ` 等 ${obj.rules.length} 项` : "";
      const ruleText = content ? `${tool}(${content})` : tool;
      return `${behaviorPrefix} ${ruleText}${extra}${destSuffix}`;
    }
  }

  const tool = typeof obj.toolName === "string" && obj.toolName ? obj.toolName : fallbackToolName;
  const ruleText =
    (typeof obj.ruleContent === "string" && obj.ruleContent.trim()) ||
    (typeof obj.rule === "string" && obj.rule.trim()) ||
    "";
  if (ruleText) {
    return `${behaviorPrefix} ${tool}(${ruleText})${destSuffix}`;
  }
  return `${behaviorPrefix} ${tool}${destSuffix}`;
}

export function PermissionDock({ tab }: { tab: TabState }) {
  const request = tab.chat.pending[0];
  if (!request) return null;
  if (request.acpOptions) return <AcpDock key={request.requestId} request={request} />;
  if (request.toolName === "AskUserQuestion") return <QuestionDock key={request.requestId} request={request} />;
  if (request.toolName === "ExitPlanMode") return <PlanDock key={request.requestId} request={request} />;
  return <ToolDock key={request.requestId} request={request} />;
}

function AcpDock({ request }: { request: PermissionRequest }) {
  const respond = useApp((state) => state.respondAcp);
  const options = request.acpOptions ?? [];
  const allow = options.find((option) => option.kind === "allow_once");
  const reject = options.find((option) => option.kind === "reject_once");
  useDockKeys(
    () => { if (allow) void respond(request.requestId, allow.optionId); },
    () => { if (reject) void respond(request.requestId, reject.optionId); },
  );
  const labels: Record<string, string> = { allow_once: "允许", allow_always: "始终允许", reject_once: "拒绝", reject_always: "始终拒绝" };
  const ordered = [...options].sort((a, b) => Number(!a.kind.startsWith("reject")) - Number(!b.kind.startsWith("reject")));
  const input = request.input;
  return (
    <Frame title={`需要确认 · ${request.toolName}`}>
      {request.toolName === "Bash" ? (
        <div className="rounded-[10px] border border-line bg-canvas px-3 py-2 font-mono text-[12.5px] text-ink">$ {String(input.command ?? "")}</div>
      ) : request.toolName === "Edit" || request.toolName === "Write" ? (
        <DiffPreview oldText={String(input.old_string ?? "")} newText={String(input.new_string ?? input.content ?? "")} file={String(input.file_path ?? "")} />
      ) : request.description ? <div className="text-[13.5px] text-muted">{request.description}</div> : null}
      <div className="flex justify-end gap-2">
        {ordered.map((option) => {
          const primary = option === allow;
          return <button key={option.optionId} type="button" onClick={() => void respond(request.requestId, option.optionId)}
            className={primary
              ? "inline-flex items-center gap-1.5 rounded-[9px] bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90"
              : "inline-flex items-center gap-1.5 rounded-[9px] border border-line bg-surface-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"}>
            <span>{labels[option.kind] ?? option.name}</span>
            {option === allow && <span className="font-mono text-[11px] opacity-70">Enter</span>}
            {option === reject && <span className="font-mono text-[11px] text-muted">Esc</span>}
          </button>;
        })}
      </div>
    </Frame>
  );
}

function Frame({
  title,
  agentId,
  decisionReason,
  children,
}: {
  title: string;
  agentId?: string | null;
  decisionReason?: unknown;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const formattedReason = formatDecisionReason(decisionReason);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="popover-panel mb-2.5 flex flex-col gap-3 rounded-[14px] p-4 outline-none"
    >
      <div className="flex flex-wrap items-center gap-2 font-mono text-[12px] font-medium text-warn">
        <IconShieldQuestion size={14} />
        <span>{title}</span>
        {agentId && (
          <span className="rounded-full border border-blue/25 bg-blue-soft px-2 py-0.5 font-mono text-[11px] font-normal text-blue">
            子 Agent · {agentId}
          </span>
        )}
      </div>
      {formattedReason && (
        <div className="rounded-[9px] border border-line bg-surface/60 px-3 py-1.5 text-[12.5px] leading-[1.5] text-muted">
          <span className="font-medium text-ink/85">原因：</span>
          <span>{formattedReason}</span>
        </div>
      )}
      {children}
    </div>
  );
}

function ToolDock({ request }: { request: PermissionRequest }) {
  const [reason, setReason] = useState("");
  const [remember, setRemember] = useState(false);
  const respond = useApp((state) => state.respond);
  const allow = () => void respond(request.requestId, { behavior: "allow" }, remember);
  const deny = () => void respond(request.requestId, { behavior: "deny", message: reason.trim() || undefined }, false);
  useDockKeys(allow, deny);

  const suggestions = Array.isArray(request.permissionSuggestions)
    ? request.permissionSuggestions.filter((item) => item != null)
    : [];

  const input = request.input;
  const preview =
    request.toolName === "Bash" ? (
      <div className="rounded-[10px] border border-line bg-canvas px-3 py-2 font-mono text-[12.5px] text-ink">
        $ {String(input.command ?? "")}
      </div>
    ) : request.toolName === "Edit" ? (
      <DiffPreview
        oldText={String(input.old_string ?? "")}
        newText={String(input.new_string ?? "")}
        file={String(input.file_path ?? "")}
      />
    ) : (
      <pre className="max-h-40 overflow-auto rounded-[10px] border border-line bg-canvas p-2.5 font-mono text-[12px] text-ink">
        {JSON.stringify(input, null, 2)}
      </pre>
    );

  return (
    <Frame
      title={`需要确认 · ${request.toolName}`}
      agentId={request.agentId}
      decisionReason={request.decisionReason}
    >
      {request.description && <div className="text-[13.5px] text-muted">{request.description}</div>}
      {preview}
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-[11.5px] text-subtle">快速授权：</span>
          {suggestions.map((suggestion, index) => {
            const label = formatSuggestionLabel(suggestion, request.toolName);
            return (
              <button
                key={index}
                type="button"
                title={label}
                onClick={() =>
                  void respond(
                    request.requestId,
                    { behavior: "allow", updatedPermissions: [suggestion] },
                    false,
                  )
                }
                className="max-w-full truncate rounded-full border border-blue/30 bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:border-blue/50 hover:bg-blue/15"
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
      <input
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        placeholder="拒绝原因（可选）"
        className="rounded-[9px] border border-line bg-canvas px-3 py-1.5 text-[13px] text-ink outline-none placeholder:text-subtle focus:border-line-strong"
      />
      <div className="flex items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-muted">
          <input
            type="checkbox"
            checked={remember}
            onChange={(event) => setRemember(event.target.checked)}
            className="rounded border-line-strong"
          />
          <span>本会话内始终允许 {request.toolName}</span>
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={deny}
            className="inline-flex items-center gap-1.5 rounded-[9px] border border-line bg-surface-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
          >
            <IconX size={13} />
            <span>拒绝</span>
            <span className="font-mono text-[11px] text-muted">Esc</span>
          </button>
          <button
            type="button"
            onClick={allow}
            className="inline-flex items-center gap-1.5 rounded-[9px] bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90"
          >
            <IconCheck size={13} />
            <span>允许</span>
            <span className="font-mono text-[11px] opacity-70">Enter</span>
          </button>
        </div>
      </div>
    </Frame>
  );
}

function DiffPreview({ oldText, newText, file }: { oldText: string; newText: string; file: string }) {
  const lines = lineDiff(oldText, newText);
  const counts = diffCounts(lines);
  return (
    <pre className="max-h-48 overflow-auto rounded-[10px] border border-line bg-canvas p-2.5 font-mono text-[12px] leading-[1.6]">
      <div className="mb-1 text-muted">
        {file} <span className="text-ok">+{counts.added}</span> <span className="text-danger">−{counts.removed}</span>
      </div>
      {lines.map((line, index) => (
        <div key={index} className={line.kind === "add" ? "text-ok" : "text-danger"}>
          {line.kind === "add" ? "+ " : "− "}
          {line.text}
        </div>
      ))}
    </pre>
  );
}

function QuestionDock({ request }: { request: PermissionRequest }) {
  const questions = (request.input.questions as Question[] | undefined) ?? [];
  const [selected, setSelected] = useState<Record<number, string[]>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const respond = useApp((state) => state.respond);

  const toggle = (index: number, label: string, multi: boolean) => {
    setSelected((current) => {
      const picked = current[index] ?? [];
      if (picked.includes(label)) return { ...current, [index]: picked.filter((item) => item !== label) };
      return { ...current, [index]: multi ? [...picked, label] : [label] };
    });
  };

  const answerFor = (index: number): string => {
    const picked = (selected[index] ?? []).filter((label) => label !== OTHER);
    const free = (other[index] ?? "").trim();
    const parts = free && (selected[index] ?? []).includes(OTHER) ? [...picked, free] : picked;
    return parts.join(", ");
  };

  const complete = questions.length > 0 && questions.every((_, index) => answerFor(index) !== "");

  const submit = () => {
    const answers = Object.fromEntries(questions.map((question, index) => [question.question, answerFor(index)]));
    void respond(request.requestId, { behavior: "allow", updatedInput: { ...request.input, answers } }, false);
  };

  const cancel = () => void respond(request.requestId, { behavior: "deny", message: "用户未回答这些问题。" }, false);

  return (
    <Frame
      title="Claude 需要你的选择"
      agentId={request.agentId}
      decisionReason={request.decisionReason}
    >
      {questions.map((question, index) => {
        const multi = question.multiSelect === true;
        const picked = selected[index] ?? [];
        return (
          <div key={question.question} className="flex flex-col gap-2">
            <div className="text-[14px] font-medium text-ink">{question.question}</div>
            <div className="flex flex-wrap gap-2">
              {question.options.map((option) => (
                <Chip
                  key={option.label}
                  active={picked.includes(option.label)}
                  title={option.description}
                  onClick={() => toggle(index, option.label, multi)}
                >
                  {option.label}
                </Chip>
              ))}
              <Chip active={picked.includes(OTHER)} onClick={() => toggle(index, OTHER, multi)}>
                其他
              </Chip>
            </div>
            {picked.includes(OTHER) && (
              <input
                value={other[index] ?? ""}
                onChange={(event) => setOther((current) => ({ ...current, [index]: event.target.value }))}
                placeholder="输入你的回答"
                className="rounded-[9px] border border-line bg-canvas px-3 py-1.5 text-[13px] text-ink outline-none placeholder:text-subtle focus:border-line-strong"
              />
            )}
          </div>
        );
      })}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={cancel}
          className="rounded-[9px] border border-line bg-surface-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
        >
          跳过
        </button>
        <button
          type="button"
          disabled={!complete}
          onClick={submit}
          className="rounded-[9px] bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90"
        >
          提交
        </button>
      </div>
    </Frame>
  );
}

function PlanDock({ request }: { request: PermissionRequest }) {
  const [note, setNote] = useState("");
  const respond = useApp((state) => state.respond);
  const plan = String(request.input.plan ?? "");
  const approve = () => void respond(request.requestId, { behavior: "allow", updatedInput: request.input }, false);
  const keepPlanning = () =>
    void respond(
      request.requestId,
      { behavior: "deny", message: note.trim() ? `请继续完善计划：${note.trim()}` : "请继续完善计划。" },
      false,
    );
  useDockKeys(approve, keepPlanning);

  return (
    <Frame
      title="计划待批准"
      agentId={request.agentId}
      decisionReason={request.decisionReason}
    >
      <div className="max-h-72 overflow-auto rounded-[10px] border border-line bg-canvas px-3.5 py-2.5">
        <Markdown text={plan} />
      </div>
      <input
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="补充说明（可选）"
        className="rounded-[9px] border border-line bg-canvas px-3 py-1.5 text-[13px] text-ink outline-none placeholder:text-subtle focus:border-line-strong"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={keepPlanning}
          className="rounded-[9px] border border-line bg-surface-2 px-3 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
        >
          继续完善
        </button>
        <button
          type="button"
          onClick={approve}
          className="rounded-[9px] bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90"
        >
          批准并开始
        </button>
      </div>
    </Frame>
  );
}

function Chip({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-[13px] transition-colors ${
        active
          ? "border-accent bg-accent text-accent-ink"
          : "border-line bg-surface-2 text-ink hover:bg-hover"
      }`}
    >
      {children}
    </button>
  );
}

function useDockKeys(allow: () => void, deny: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      const target = event.target as HTMLElement | null;
      const interactive = Boolean(
        target?.tagName === "INPUT" ||
          target?.tagName === "TEXTAREA" ||
          target?.tagName === "BUTTON" ||
          target?.isContentEditable ||
          target?.closest?.('[contenteditable="true"], [contenteditable=""], [role="textbox"]'),
      );
      if (interactive) return;
      if (event.key === "Escape") {
        event.preventDefault();
        deny();
      } else if (event.key === "Enter") {
        event.preventDefault();
        allow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [allow, deny]);
}
