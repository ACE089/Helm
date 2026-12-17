import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TabState } from "../app-store";
import { useApp } from "../app-store";
import type { PermissionDecision, QuestionField, QuestionResponse, QuestionValue } from "../bridge/types";
import type { ChatState, PermissionRequest } from "../chat/types";
import { questionValue, validQuestionValue } from "../chat/questions";
import { harnessLabel } from "../harness";
import { diffCounts, lineDiff } from "../chat/tool-summary";
import { IconCheck, IconChevronDown, IconShieldQuestion, IconX } from "./Icons";
import { Markdown } from "./Markdown";
import { SimpleDiffPre } from "./SimpleDiffPre";
import { isImeComposing } from "./ime";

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

const TaskTarget = createContext<string | undefined>(undefined);

function useDecision() {
  const target = useContext(TaskTarget);
  const respond = (id: string, decision: PermissionDecision, remember: boolean) =>
    useApp.getState().respond(id, decision, remember, target);
  return { target, respond };
}

export function PermissionDock({ tab, task=false }: { tab: TabState; task?:boolean }) {
  return <>
    <AgentQuestionDock chat={tab.chat} tabId={tab.id} task={task} />
    <TaskTarget.Provider value={task ? tab.id : undefined}><RequestDock tab={tab}/></TaskTarget.Provider>
  </>;
}

export function AgentQuestionDock({ chat, tabId, threadId, task=false }: { chat: ChatState; tabId: string; threadId?: string; task?: boolean }) {
  const request = chat.pending[0];
  const optional = chat.acp?.optionalQuestions?.[0];
  return <>
    {request?.question && <QuestionDock key={`${tabId}:${threadId ?? "main"}:${request.requestId}`} request={request} tabId={tabId} threadId={threadId} harness={chat.harness} idle={false}/>}
    {!task && optional?.question && <div hidden={Boolean(request)}><QuestionDock key={`${tabId}:${threadId ?? "main"}:${optional.requestId}`} request={optional} tabId={tabId} threadId={threadId} harness={chat.harness} idle={chat.status === "idle"}/></div>}
  </>;
}

function RequestDock({tab}:{tab:TabState}) {
  const request = tab.chat.pending[0];
  if (!request) return null;
  if (request.acpOptions) return <AcpDock key={request.requestId} request={request} />;
  if (request.question) return null;
  if (request.toolName === "ExitPlanMode") return <PlanDock key={request.requestId} request={request} />;
  return <ToolDock key={request.requestId} request={request} />;
}

function AcpDock({ request }: { request: PermissionRequest }) {
  const target = useContext(TaskTarget);
  const respond = (id:string,choice:string|null)=>useApp.getState().respondAcp(id,choice,target);
  const options = (request.acpOptions ?? []).filter(o=>!target || o.kind==="allow_once" || o.kind==="reject_once" ||
    (o.kind==="allow_always" && /session|本会话/i.test(o.name)));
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
      {request.requestId.startsWith("codex-") && request.toolName === "Bash" && request.description &&
        <div className="text-ui text-muted">{request.description}</div>}
      {request.toolName === "Bash" ? (
        <div className="rounded-[10px] border border-line bg-code-block px-3 py-2 whitespace-pre-wrap break-all font-mono text-code text-ink">$ {String(input.command ?? "")}</div>
      ) : request.toolName === "Edit" || request.toolName === "Write" ? (
        <DiffPreview oldText={String(input.old_string ?? "")} newText={String(input.new_string ?? input.content ?? "")} file={String(input.file_path ?? "")} />
      ) : request.description ? <div className="text-ui text-muted">{request.description}</div> : null}
      {!ordered.length && target && <button className="self-end text-blue" onClick={()=>useApp.getState().selectTab(target)}>在原会话处理</button>}
      <div className="flex justify-end gap-2">
        {ordered.map((option) => {
          const primary = option === allow;
          return <button key={option.optionId} type="button" onClick={() => void respond(request.requestId, option.optionId)}
            className={primary
              ? "inline-flex items-center gap-1.5 rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90"
              : "inline-flex items-center gap-1.5 rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover"}>
            <span>{target && option.kind === "allow_always" ? "本会话始终允许" : labels[option.kind] ?? option.name}</span>
            {!target && option === allow && <span className="text-code-sm opacity-70">Enter</span>}
            {!target && option === reject && <span className="text-code-sm text-muted">Esc</span>}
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
  focus = true,
  children,
}: {
  title: ReactNode;
  agentId?: string | null;
  decisionReason?: unknown;
  focus?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const formattedReason = formatDecisionReason(decisionReason);
  useEffect(() => {
    if (focus && !useApp.getState().tasksOpen) ref.current?.focus();
  }, [focus]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="helm-card mb-2.5 flex min-w-0 flex-col gap-3 rounded-[14px] bg-surface-elevated p-4 shadow-[var(--popover-shadow)] outline-none"
    >
      <div className="flex flex-wrap items-center gap-2 font-mono text-ui-sm font-medium text-warn">
        <IconShieldQuestion size={14} />
        <span>{title}</span>
        {agentId && (
          <span className="rounded-full border border-blue/25 bg-blue-soft px-2 py-0.5 text-code-sm font-normal text-blue">
            子 Agent · {agentId}
          </span>
        )}
      </div>
      {formattedReason && (
        <div className="rounded-[9px] border border-line bg-surface px-3 py-1.5 text-ui-sm leading-[1.5] text-muted">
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
  const { target, respond } = useDecision();
  const allow = () => void respond(request.requestId, { behavior: "allow" }, remember);
  const deny = () => void respond(request.requestId, { behavior: "deny", message: reason.trim() || undefined }, false);
  useDockKeys(allow, deny);

  const suggestions = !target && Array.isArray(request.permissionSuggestions)
    ? request.permissionSuggestions.filter((item) => item != null)
    : [];

  const input = request.input;
  const preview =
    request.toolName === "Bash" ? (
      <div className="rounded-[10px] border border-line bg-code-block px-3 py-2 whitespace-pre-wrap break-all font-mono text-code text-ink">
        $ {String(input.command ?? "")}
      </div>
    ) : request.toolName === "Edit" ? (
      <DiffPreview
        oldText={String(input.old_string ?? "")}
        newText={String(input.new_string ?? "")}
        file={String(input.file_path ?? "")}
      />
    ) : (
      <pre className="max-h-40 overflow-auto rounded-[10px] border border-line bg-code-block p-2.5 font-mono text-code text-ink">
        {JSON.stringify(input, null, 2)}
      </pre>
    );

  return (
    <Frame
      title={`需要确认 · ${request.toolName}`}
      agentId={request.agentId}
      decisionReason={request.decisionReason}
    >
      {request.description && <div className="text-ui text-muted">{request.description}</div>}
      {preview}
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-ui-xs text-subtle">快速授权：</span>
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
                className="max-w-full truncate rounded-full border border-blue/30 bg-blue-soft px-2.5 py-1 text-ui-sm font-medium text-blue transition-colors hover:border-blue/50 hover:bg-blue/15"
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
        className="rounded-[9px] border border-line-default bg-canvas px-3 py-1.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-line-strong"
      />
      <div className="flex items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-ui-sm text-muted">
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
            className="inline-flex items-center gap-1.5 rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover"
          >
            <IconX size={13} />
            <span>拒绝</span>
            {!target && <span className="text-code-sm text-muted">Esc</span>}
          </button>
          <button
            type="button"
            onClick={allow}
            className="inline-flex items-center gap-1.5 rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90"
          >
            <IconCheck size={13} />
            <span>允许</span>
            {!target && <span className="text-code-sm opacity-70">Enter</span>}
          </button>
        </div>
      </div>
    </Frame>
  );
}

function DiffPreview({ oldText, newText, file }: { oldText: string; newText: string; file: string }) {
  const lines = useMemo(() => lineDiff(oldText, newText), [oldText, newText]);
  const counts = useMemo(() => diffCounts(lines), [lines]);
  return (
    <SimpleDiffPre
      lines={lines}
      tintPlainText
      tintRowBackground={false}
      header={
        <div className="sticky left-2.5 mb-1 w-fit text-muted">
          {file} <span className="text-ok">+{counts.added}</span>{" "}
          <span className="text-danger">−{counts.removed}</span>
        </div>
      }
      className="max-h-48 rounded-[10px] border border-line bg-code-block"
      contentClassName="p-2.5"
    />
  );
}

function QuestionDock({ request, tabId, threadId, harness, idle=false }: { request: PermissionRequest; tabId: string; threadId?: string; harness: ChatState["harness"]; idle?: boolean }) {
  const question = request.question!;
  const fields = question.fields;
  const codex = question.source === "codex";
  const optional = !question.blocking;
  const [values, setValues] = useState<Record<string, QuestionValue>>(() => Object.fromEntries(fields
    .filter(field => field.default !== undefined).map(field => [field.id, field.default!])));
  const [selected, setSelected] = useState<Record<string, number[]>>(() => Object.fromEntries(fields.filter(field => field.default !== undefined).map(field => {
    const defaults = Array.isArray(field.default) ? field.default : [field.default];
    return [field.id, field.options.flatMap((option, index) => defaults.includes(option.value) ? [index] : [])];
  })));
  const [other, setOther] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const own = <T,>(record: Record<string, T>, id: string): T | undefined =>
    Object.prototype.hasOwnProperty.call(record, id) ? record[id] : undefined;

  const answerFor = (field: QuestionField): QuestionValue | undefined => questionValue(
    field, own(selected, field.id), own(values, field.id), own(other, field.id) ?? "", question.source, touched.has(field.id),
  );
  const complete = fields.length > 0 && fields.every(field => validQuestionValue(field, answerFor(field), question.source));
  const send = (response: QuestionResponse) => {
    if (submitting) return;
    setSubmitting(true);
    void useApp.getState().answerQuestion(tabId, request.requestId, response, threadId).finally(() => setSubmitting(false));
  };
  const toggle = (field: QuestionField, index: number) => {
    setTouched(current => new Set(current).add(field.id));
    setSelected(current => {
      const picked = own(current, field.id) ?? [];
      return { ...current, [field.id]: picked.includes(index) ? picked.filter(item => item !== index)
        : field.type === "array" ? [...picked, index] : [index] };
    });
  };
  const title = optional ? <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}
    className="flex items-center gap-1 text-warn"><IconChevronDown size={13} className={collapsed ? "-rotate-90 transition-transform" : "transition-transform"} />
    <span>{harnessLabel(harness)} 提问 · 可稍后回答</span></button> : `${harnessLabel(harness)} 等待你的回答`;
  const renderField = (field: QuestionField) => {
    const picked = own(selected, field.id) ?? [];
    return <div key={field.id} className="flex flex-col gap-2">
      <div className="text-ui font-medium text-ink whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{field.question}{!field.required && "（可选）"}</div>
      {field.description && <div className="text-ui text-muted whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{field.description}</div>}
      {field.options.length > 0 && <div className="flex flex-wrap gap-2">
        {field.options.map((option, index) => <Chip key={index} active={picked.includes(index)} long title={option.description}
          onClick={() => toggle(field, index)}>{option.label}</Chip>)}
        {field.isOther && <Chip active={picked.includes(-1)} long onClick={() => toggle(field, -1)}>其他</Chip>}
      </div>}
      {field.type === "boolean" && <div className="flex flex-wrap gap-2">{[true, false].map(value =>
        <Chip key={String(value)} active={own(values, field.id) === value} onClick={() => setValues(current => {
          if (!field.required && own(current, field.id) === value) {
            const next = { ...current };
            delete next[field.id];
            return next;
          }
          return { ...current, [field.id]: value };
        })}>{value ? "是" : "否"}</Chip>)}</div>}
      {((!field.options.length && field.type !== "boolean" && (field.type !== "array" || field.isOther)) || picked.includes(-1)) &&
        <input type={field.isSecret ? "password" : field.type === "number" || field.type === "integer" ? "number" : "text"}
          aria-label={field.question} autoComplete="off"
          value={picked.includes(-1) ? own(other, field.id) ?? "" : String(own(values, field.id) ?? "")}
          onChange={event => {
            const value = event.currentTarget.value;
            if (picked.includes(-1)) setOther(current => ({ ...current, [field.id]: value }));
            else setValues(current => ({ ...current, [field.id]: value }));
          }}
          placeholder={field.isSecret ? "输入密钥（不会显示）" : "输入你的回答"}
          className="rounded-[9px] border border-line-default bg-canvas px-3 py-1.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-line-strong" />}
    </div>;
  };
  return <Frame title={title} agentId={request.agentId} decisionReason={request.decisionReason} focus={!optional}>
    {!(optional && collapsed) && <>
      <div className="max-h-[min(42vh,360px)] overflow-y-auto">
        {question.message && <div className="mb-3 text-ui text-muted whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{question.message}</div>}
        {codex ? fields[page] && <div className="flex flex-col gap-2"><div className="text-code-sm text-subtle">{page + 1} / {fields.length}</div>{renderField(fields[page])}</div>
          : <div className="flex flex-col gap-3">{fields.map(renderField)}</div>}
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" disabled={submitting} onClick={() => send({ action: question.source === "acp" ? "decline" : "cancel" })}
          className="rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50">{question.source === "acp" ? "拒绝" : "跳过"}</button>
        {question.source === "acp" && <button type="button" disabled={submitting} onClick={() => send({ action: "cancel" })}
          className="rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50">取消</button>}
        {codex && page > 0 && <button type="button" onClick={() => setPage(value => value - 1)} className="rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink">上一题</button>}
        {codex && page < fields.length - 1 ? <button type="button" disabled={!validQuestionValue(fields[page], answerFor(fields[page]), question.source)}
          onClick={() => setPage(value => value + 1)} className="rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink disabled:opacity-50">下一题</button>
          : <button type="button" disabled={!complete || submitting} onClick={() => send({ action: "accept",
            content: Object.fromEntries(fields.flatMap(field => { const value = answerFor(field); return value === undefined ? [] : [[field.id, value]]; })) })}
            className="rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50">{codex && idle && question.asyncMessage ? "发送并继续" : "提交"}</button>}
      </div>
    </>}
  </Frame>;
}

function PlanDock({ request }: { request: PermissionRequest }) {
  const [note, setNote] = useState("");
  const { respond } = useDecision();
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
      <div className="max-h-72 overflow-auto rounded-[10px] border border-line bg-surface px-3.5 py-2.5">
        <Markdown text={plan} />
      </div>
      <input
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="补充说明（可选）"
        className="rounded-[9px] border border-line-default bg-canvas px-3 py-1.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-line-strong"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={keepPlanning}
          className="rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover"
        >
          继续完善
        </button>
        <button
          type="button"
          onClick={approve}
          className="rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90"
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
  long = false,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title?: string;
  long?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-ui transition-colors ${
        long ? "max-w-full whitespace-normal [overflow-wrap:anywhere]" : ""
      } ${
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
      if (useApp.getState().tasksOpen || event.defaultPrevented || isImeComposing(event)) return;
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
