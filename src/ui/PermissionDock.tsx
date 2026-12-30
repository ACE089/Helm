import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { TabState } from "../app-store";
import { useApp } from "../app-store";
import type { PermissionDecision, QuestionField, QuestionResponse, QuestionValue } from "../bridge/types";
import type { ChatState, PermissionRequest } from "../chat/types";
import { questionValue, validQuestionValue } from "../chat/questions";
import { harnessLabel } from "../harness";
import { msg } from "../locale";
import { diffCounts, lineDiff } from "../chat/tool-summary";
import { HarnessIcon, IconCheck, IconChevronDown, IconShieldQuestion, IconX } from "./Icons";
import { Markdown } from "./Markdown";
import { SimpleDiffPre } from "./SimpleDiffPre";
import { isImeComposing } from "./ime";

function destinationLabel(key: string): string {
  switch (key) {
    case "session": return msg("本会话");
    case "localSettings": return msg("本项目(本地)");
    case "projectSettings": return msg("本项目");
    case "userSettings": return msg("全局");
    default: return key;
  }
}

function modeLabel(key: string): string {
  switch (key) {
    case "default": return msg("询问");
    case "auto": return msg("自动");
    case "acceptEdits": return msg("自动编辑");
    case "plan": return msg("计划");
    default: return key;
  }
}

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

function formatRuleSuggestion(
  isDeny: boolean,
  rule: string,
  extraCount: number,
  dest: string,
): string {
  if (isDeny) {
    if (extraCount > 1 && dest) return msg("拒绝 {rule} 等 {count} 项 · {dest}", { rule, count: extraCount, dest });
    if (extraCount > 1) return msg("拒绝 {rule} 等 {count} 项", { rule, count: extraCount });
    if (dest) return msg("拒绝 {rule} · {dest}", { rule, dest });
    return msg("拒绝 {rule}", { rule });
  }
  if (extraCount > 1 && dest) return msg("始终允许 {rule} 等 {count} 项 · {dest}", { rule, count: extraCount, dest });
  if (extraCount > 1) return msg("始终允许 {rule} 等 {count} 项", { rule, count: extraCount });
  if (dest) return msg("始终允许 {rule} · {dest}", { rule, dest });
  return msg("始终允许 {rule}", { rule });
}

function formatSuggestionLabel(suggestion: unknown, fallbackToolName: string): string {
  if (typeof suggestion === "string") return suggestion.trim() || msg("允许 {tool}", { tool: fallbackToolName });
  if (!suggestion || typeof suggestion !== "object") return msg("允许 {tool}", { tool: fallbackToolName });

  const obj = suggestion as Record<string, unknown>;
  if (typeof obj.label === "string" && obj.label.trim()) return obj.label.trim();

  const rawDest = typeof obj.destination === "string" ? obj.destination : "";
  const dest = rawDest ? destinationLabel(rawDest) : "";

  if (obj.type === "setMode" && typeof obj.mode === "string") {
    const modeName = modeLabel(obj.mode);
    return dest
      ? msg("切换至{mode}模式 · {dest}", { mode: modeName, dest })
      : msg("切换至{mode}模式", { mode: modeName });
  }

  if (obj.type === "addDirectories" && Array.isArray(obj.directories) && obj.directories.length > 0) {
    const dirs = obj.directories
      .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      .slice(0, 2)
      .join(", ");
    if (dirs) {
      return dest
        ? msg("允许访问目录 {dirs} · {dest}", { dirs, dest })
        : msg("允许访问目录 {dirs}", { dirs });
    }
  }

  const isDeny = obj.behavior === "deny";
  if (Array.isArray(obj.rules) && obj.rules.length > 0) {
    const first = obj.rules[0];
    if (first && typeof first === "object") {
      const rule = first as Record<string, unknown>;
      const tool = typeof rule.toolName === "string" && rule.toolName ? rule.toolName : fallbackToolName;
      const content = typeof rule.ruleContent === "string" ? rule.ruleContent.trim() : "";
      const ruleText = content ? `${tool}(${content})` : tool;
      return formatRuleSuggestion(isDeny, ruleText, obj.rules.length, dest);
    }
  }

  const tool = typeof obj.toolName === "string" && obj.toolName ? obj.toolName : fallbackToolName;
  const ruleText =
    (typeof obj.ruleContent === "string" && obj.ruleContent.trim()) ||
    (typeof obj.rule === "string" && obj.rule.trim()) ||
    "";
  return formatRuleSuggestion(isDeny, ruleText ? `${tool}(${ruleText})` : tool, 1, dest);
}

interface DockTarget {
  tabId?: string;
  threadId?: string;
  task?: boolean;
}

const DockTargetContext = createContext<DockTarget>({});

function isUserTyping(): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return active.value !== "";
  return Boolean(active?.isContentEditable && active.textContent?.trim());
}

function useDecision() {
  const target = useContext(DockTargetContext);
  const respond = (id: string, decision: PermissionDecision, remember: boolean) =>
    useApp.getState().respond(id, decision, remember, target.tabId, target.threadId);
  return { target, respond };
}

export function PermissionDock({ tab, task=false }: { tab: TabState; task?:boolean }) {
  return <>
    <AgentQuestionDock chat={tab.chat} tabId={tab.id} task={task} />
    <DockTargetContext.Provider value={{ tabId: task ? tab.id : undefined, task }}>
      <RequestDock chat={tab.chat} />
    </DockTargetContext.Provider>
  </>;
}

export function SideChatPermissionDock({
  chat,
  tabId,
  threadId,
}: {
  chat: ChatState;
  tabId: string;
  threadId: string;
}) {
  return <>
    <AgentQuestionDock chat={chat} tabId={tabId} threadId={threadId} />
    <DockTargetContext.Provider value={{ tabId, threadId, task: false }}>
      <RequestDock chat={chat} />
    </DockTargetContext.Provider>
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

function RequestDock({ chat }: { chat: ChatState }) {
  const request = chat.pending[0];
  if (!request) return null;
  if (request.acpOptions) return <AcpDock key={request.requestId} request={request} />;
  if (request.question) return null;
  if (request.toolName === "ExitPlanMode") return <PlanDock key={request.requestId} request={request} />;
  return <ToolDock key={request.requestId} request={request} />;
}

function handleLocalDockKey(
  event: ReactKeyboardEvent<HTMLDivElement>,
  allow: () => void,
  deny: () => void,
) {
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
    event.stopPropagation();
    deny();
  } else if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    allow();
  }
}

const GENERIC_ACP_OPTION_NAMES: Record<string, RegExp> = {
  allow_once: /^(?:allow(?:\s+once)?|approve|yes|permit|允许(?:一次)?)$/i,
  allow_always: /^(?:always\s+allow|allow\s+always|始终允许)$/i,
  reject_once: /^(?:reject(?:\s+once)?|deny|no|cancel|decline|拒绝(?:一次)?)$/i,
  reject_always: /^(?:always\s+(?:reject|deny)|(?:reject|deny)\s+always|始终拒绝)$/i,
};

const SESSION_ALLOW_ALWAYS_NAME =
  /^(?:(?:always\s+)?allow\s+(?:for\s+|in\s+)?(?:this\s+)?session|本会话(?:内)?(?:始终)?允许)$/i;

const ACP_URL_INPUT_KEYS = [
  "url",
  "Url",
  "URL",
  "target_url",
  "targetUrl",
  "execute_url",
  "executeUrl",
  "page_url",
  "pageUrl",
  "navigate_url",
  "navigateUrl",
  "href",
  "uri",
  "URI",
] as const;

const MAX_ACP_PREVIEW_JSON_CHARS = 2400;

export function formatAcpOptionLabel(
  option: { optionId: string; name: string; kind: string },
  allOptions: readonly { optionId: string; name: string; kind: string }[],
  isTask = false,
): string {
  const labels: Record<string, string> = {
    allow_once: msg("允许"),
    allow_always: msg("始终允许"),
    reject_once: msg("拒绝"),
    reject_always: msg("始终拒绝"),
  };
  const trimmedName = option.name.trim();
  const sameKindCount = allOptions.filter((candidate) => candidate.kind === option.kind).length;
  if (isTask && option.kind === "allow_always" && sameKindCount === 1) {
    return msg("本会话始终允许");
  }
  if (sameKindCount > 1 && trimmedName) {
    return SESSION_ALLOW_ALWAYS_NAME.test(trimmedName) && option.kind === "allow_always"
      ? msg("本会话始终允许")
      : trimmedName;
  }
  if (option.kind === "allow_always" && SESSION_ALLOW_ALWAYS_NAME.test(trimmedName)) {
    return msg("本会话始终允许");
  }
  const generic = GENERIC_ACP_OPTION_NAMES[option.kind];
  if (!trimmedName || (generic && generic.test(trimmedName))) {
    return labels[option.kind] ?? (trimmedName || option.optionId);
  }
  return trimmedName;
}

export type AcpPermissionPreview =
  | { kind: "urls"; urls: string[] }
  | { kind: "code"; text: string }
  | { kind: "json"; text: string };

export function extractAcpPermissionPreview(
  request: Pick<PermissionRequest, "toolName" | "input" | "description">,
): AcpPermissionPreview | null {
  const input = request.input ?? {};
  const description = request.description?.trim() ?? "";

  const urls: string[] = [];
  const pushUrl = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || urls.includes(trimmed)) return;
    urls.push(trimmed);
  };
  for (const key of ACP_URL_INPUT_KEYS) {
    pushUrl(input[key]);
  }
  if (Array.isArray(input.urls)) {
    for (const item of input.urls) pushUrl(item);
  }
  if (urls.length > 0) {
    return { kind: "urls", urls };
  }

  if (request.toolName === "Read") {
    const filePath = typeof input.file_path === "string" ? input.file_path.trim() : "";
    if (filePath && filePath !== description) return { kind: "code", text: filePath };
    return null;
  }
  if (request.toolName === "Grep") {
    const pattern = typeof input.pattern === "string" ? input.pattern.trim() : "";
    if (pattern && pattern !== description) return { kind: "code", text: pattern };
    return null;
  }

  const entries = Object.entries(input).filter(([key, value]) => {
    if (value === undefined || value === null || value === "") return false;
    if (key === "title" && typeof value === "string" && value.trim() === description) return false;
    return true;
  });
  if (entries.length === 0) return null;
  const serialized = JSON.stringify(Object.fromEntries(entries), null, 2);
  if (!serialized || serialized === "{}") return null;
  const text =
    serialized.length > MAX_ACP_PREVIEW_JSON_CHARS
      ? `${serialized.slice(0, MAX_ACP_PREVIEW_JSON_CHARS)}…`
      : serialized;
  return { kind: "json", text };
}

function AcpDock({ request }: { request: PermissionRequest }) {
  const target = useContext(DockTargetContext);
  const isTask = Boolean(target.task);
  const isSideChat = Boolean(target.threadId);
  const [typing] = useState(() => (isSideChat ? isUserTyping() : false));
  const respond = (id: string, choice: string | null) =>
    useApp.getState().respondAcp(id, choice, target.tabId, target.threadId);
  const options = (request.acpOptions ?? []).filter(o => !isTask || o.kind === "allow_once" || o.kind === "reject_once" ||
    (o.kind === "allow_always" && /session|本会话/i.test(o.name)));
  const allow = options.find((option) => option.kind === "allow_once");
  const reject = options.find((option) => option.kind === "reject_once");
  const approve = () => { if (allow) void respond(request.requestId, allow.optionId); };
  const deny = () => { if (reject) void respond(request.requestId, reject.optionId); };
  useDockKeys(approve, deny, !isSideChat);
  const ordered = [...options].sort((a, b) => Number(!a.kind.startsWith("reject")) - Number(!b.kind.startsWith("reject")));
  const input = request.input;
  const extraPreview =
    request.toolName === "Bash" || request.toolName === "Edit" || request.toolName === "Write"
      ? null
      : extractAcpPermissionPreview(request);
  return (
    <Frame
      title={msg("需要确认 · {tool}", { tool: request.toolName })}
      focus={!isSideChat || !typing}
      onKeyDown={isSideChat ? (event) => handleLocalDockKey(event, approve, deny) : undefined}
    >
      {request.requestId.startsWith("codex-") && request.toolName === "Bash" && request.description &&
        <div className="text-ui text-muted">{request.description}</div>}
      {request.toolName === "Bash" ? (
        <div className="rounded-[10px] border border-line bg-code-block px-3 py-2 whitespace-pre-wrap break-all font-mono text-code text-ink">$ {String(input.command ?? "")}</div>
      ) : request.toolName === "Edit" || request.toolName === "Write" ? (
        <DiffPreview oldText={String(input.old_string ?? "")} newText={String(input.new_string ?? input.content ?? "")} file={String(input.file_path ?? "")} />
      ) : (
        <>
          {request.description && <div className="text-ui text-muted">{request.description}</div>}
          {extraPreview?.kind === "urls" ? (
            <div className="space-y-1 rounded-[10px] border border-line bg-code-block px-3 py-2 font-mono text-code text-ink">
              {extraPreview.urls.map((url) => (
                <div key={url} className="whitespace-pre-wrap break-all">
                  {url}
                </div>
              ))}
            </div>
          ) : extraPreview?.kind === "code" ? (
            <div className="rounded-[10px] border border-line bg-code-block px-3 py-2 whitespace-pre-wrap break-all font-mono text-code text-ink">
              {extraPreview.text}
            </div>
          ) : extraPreview?.kind === "json" ? (
            <pre className="max-h-36 overflow-auto rounded-[10px] border border-line bg-code-block p-2.5 font-mono text-code text-ink">
              {extraPreview.text}
            </pre>
          ) : null}
        </>
      )}
      {!ordered.length && isTask && target.tabId && <button className="self-end text-blue" onClick={() => useApp.getState().selectTab(target.tabId!)}>{msg("在原会话处理")}</button>}
      <div className="flex flex-wrap justify-end gap-2">
        {ordered.map((option) => {
          const primary = option === allow;
          const label = formatAcpOptionLabel(option, ordered, isTask);
          return <button key={option.optionId} type="button" title={option.name !== label ? option.name : undefined} onClick={() => void respond(request.requestId, option.optionId)}
            className={primary
              ? "inline-flex max-w-full items-center gap-1.5 rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90"
              : "inline-flex max-w-full items-center gap-1.5 rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover"}>
            <span className="truncate">{label}</span>
            {!isTask && !isSideChat && option === allow && <span className="shrink-0 text-code-sm opacity-70">Enter</span>}
            {!isTask && !isSideChat && option === reject && <span className="shrink-0 text-code-sm text-muted">Esc</span>}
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
  icon = <IconShieldQuestion size={15} className="shrink-0 text-warn" />,
  aside,
  onKeyDown,
  children,
}: {
  title: ReactNode;
  icon?: ReactNode;
  aside?: ReactNode;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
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
      onKeyDown={onKeyDown}
      className="helm-card relative z-10 mb-2.5 flex min-w-0 flex-col gap-3 rounded-[14px] bg-surface-elevated p-4 shadow-[var(--popover-shadow)] outline-none"
    >
      <div className="flex flex-wrap items-center gap-2 text-ui font-medium text-ink">
        {icon}
        <span>{title}</span>
        {agentId && (
          <span className="rounded-full border border-blue/25 bg-blue-soft px-2 py-0.5 text-code-sm font-normal text-blue">
            {msg("子 Agent · {id}", { id: agentId })}
          </span>
        )}
        {aside && <span className="ml-auto">{aside}</span>}
      </div>
      {formattedReason && (
        <div className="rounded-[9px] border border-line bg-surface px-3 py-1.5 text-ui-sm leading-[1.5] text-muted">
          <span className="font-medium text-ink/85">{msg("原因：")}</span>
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
  const isTask = Boolean(target.task);
  const isSideChat = Boolean(target.threadId);
  const [typing] = useState(() => (isSideChat ? isUserTyping() : false));
  const allow = () => void respond(request.requestId, { behavior: "allow" }, remember);
  const deny = () => void respond(request.requestId, { behavior: "deny", message: reason.trim() || undefined }, false);
  useDockKeys(allow, deny, !isSideChat);

  const suggestions = !isTask && Array.isArray(request.permissionSuggestions)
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
      title={msg("需要确认 · {tool}", { tool: request.toolName })}
      agentId={request.agentId}
      decisionReason={request.decisionReason}
      focus={!isSideChat || !typing}
      onKeyDown={isSideChat ? (event) => handleLocalDockKey(event, allow, deny) : undefined}
    >
      {request.description && <div className="text-ui text-muted">{request.description}</div>}
      {preview}
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-ui-xs text-subtle">{msg("快速授权：")}</span>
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
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        placeholder={msg("拒绝原因（可选）")}
        className="rounded-[9px] border border-line-default bg-canvas px-3 py-1.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-line-strong"
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-ui-sm text-muted">
          <input
            type="checkbox"
            checked={remember}
            onChange={(event) => setRemember(event.target.checked)}
            className="rounded border-line-strong"
          />
          <span>{msg("本会话内始终允许 {tool}", { tool: request.toolName })}</span>
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={deny}
            className="inline-flex items-center gap-1.5 rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover"
          >
            <IconX size={13} />
            <span>{msg("拒绝")}</span>
            {!isTask && !isSideChat && <span className="text-code-sm text-muted">Esc</span>}
          </button>
          <button
            type="button"
            onClick={allow}
            className="inline-flex items-center gap-1.5 rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90"
          >
            <IconCheck size={13} />
            <span>{msg("允许")}</span>
            {!isTask && !isSideChat && <span className="text-code-sm opacity-70">Enter</span>}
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
  // ACP forms are short settings shown together; Claude and Codex ask one question at a time.
  const paged = question.source !== "acp";
  const root = useRef<HTMLDivElement>(null);
  // Taking the focus mid-sentence would turn the next keystrokes into an answer.
  const [typing] = useState(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return active.value !== "";
    return Boolean(active?.isContentEditable && active.textContent?.trim());
  });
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
  const current = paged ? fields[page] : undefined;
  const last = !current || page >= fields.length - 1;
  const ready = current && !last ? validQuestionValue(current, answerFor(current), question.source) : complete;
  const submit = () => send({ action: "accept",
    content: Object.fromEntries(fields.flatMap(field => { const value = answerFor(field); return value === undefined ? [] : [[field.id, value]]; })) });
  const advance = () => {
    if (!ready || submitting) return;
    if (last) submit();
    else setPage(value => value + 1);
  };
  const pick = (field: QuestionField, index: number) => {
    setTouched(touchedNow => new Set(touchedNow).add(field.id));
    setSelected(record => {
      const picked = own(record, field.id) ?? [];
      return { ...record, [field.id]: picked.includes(index) ? picked.filter(item => item !== index)
        : field.type === "array" ? [...picked, index] : [index] };
    });
  };
  // The next question replaces the focused option, so keep the keyboard inside the card.
  useEffect(() => {
    if (page > 0) root.current?.parentElement?.focus();
  }, [page]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (event.key === "Enter" && !target.closest("[data-action]")) {
      event.preventDefault();
      // A form can arrive already filled in; sending it takes a deliberate step into the card.
      if (question.source !== "acp" || target !== event.currentTarget) advance();
      return;
    }
    if (target.tagName === "INPUT") return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const options = [...root.current?.querySelectorAll<HTMLElement>("[data-option]") ?? []];
      if (!options.length) return;
      event.preventDefault();
      const at = options.indexOf(target);
      const step = event.key === "ArrowDown" ? 1 : -1;
      options[at < 0 ? (step > 0 ? 0 : options.length - 1) : (at + step + options.length) % options.length].focus();
    } else if (current && /^[1-9]$/.test(event.key)) {
      const index = Number(event.key) - 1;
      if (index < current.options.length) {
        event.preventDefault();
        pick(current, index);
      }
    }
  };

  const title = optional ? <button type="button" data-action aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}
    className="flex items-center gap-1 text-ink">
    <span>{msg("{harness} 有个问题，可稍后回答", { harness: harnessLabel(harness) })}</span>
    <IconChevronDown size={13} className={`text-muted transition-transform ${collapsed ? "-rotate-90" : ""}`} /></button>
    : msg("{harness} 想确认一下", { harness: harnessLabel(harness) });

  const renderField = (field: QuestionField) => {
    const picked = own(selected, field.id) ?? [];
    const multiple = field.type === "array";
    const free = !field.options.length && field.type !== "boolean" && (!multiple || field.isOther);
    return <div key={field.id} className="flex flex-col gap-2.5">
      <div>
        <div className="text-prose !leading-[1.5] text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">{field.question}
          {(multiple || !field.required) && <span className="ml-1.5 text-ui-sm text-subtle">{[multiple && msg("可多选"), !field.required && msg("可选")].filter(Boolean).join(" · ")}</span>}</div>
        {field.description && <div className="mt-1 text-ui-sm text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{field.description}</div>}
      </div>
      {field.options.length > 0 && <div role={multiple ? "group" : "radiogroup"} aria-label={field.question} className="flex flex-col gap-1">
        {field.options.map((option, index) => <OptionRow key={index} active={picked.includes(index)} multiple={multiple}
          label={option.label} description={option.description} hint={paged && index < 9 ? index + 1 : undefined}
          onClick={() => pick(field, index)} />)}
        {field.isOther && <label className={optionRowClass(picked.includes(-1))}>
          <OptionMark active={picked.includes(-1)} multiple={multiple} />
          <input autoCorrect="off" autoCapitalize="off" spellCheck={false} type={field.isSecret ? "password" : "text"} data-option autoComplete="off" aria-label={msg("{question}：其他回答", { question: field.question })}
            value={own(other, field.id) ?? ""} placeholder={msg("其他，直接输入…")}
            onChange={event => {
              const value = event.currentTarget.value;
              setOther(record => ({ ...record, [field.id]: value }));
              // Typing chooses this row; clearing the text gives the choice back.
              if (Boolean(value.trim()) !== picked.includes(-1)) pick(field, -1);
            }}
            onFocus={() => {
              if (own(other, field.id)?.trim() && !picked.includes(-1)) pick(field, -1);
            }}
            className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-subtle" />
        </label>}
      </div>}
      {field.type === "boolean" && <div role="radiogroup" aria-label={field.question} className="flex flex-col gap-1">{[true, false].map(value =>
        <OptionRow key={String(value)} active={own(values, field.id) === value} multiple={false} label={value ? msg("是") : msg("否")}
          onClick={() => setValues(record => {
            if (!field.required && own(record, field.id) === value) {
              const next = { ...record };
              delete next[field.id];
              return next;
            }
            return { ...record, [field.id]: value };
          })} />)}</div>}
      {free && <input autoCorrect="off" autoCapitalize="off" spellCheck={false} type={field.isSecret ? "password" : field.type === "number" || field.type === "integer" ? "number" : "text"}
        aria-label={field.question} autoComplete="off" value={String(own(values, field.id) ?? "")}
        onChange={event => {
          const value = event.currentTarget.value;
          setValues(record => ({ ...record, [field.id]: value }));
        }}
        placeholder={field.isSecret ? msg("输入密钥（不会显示）") : msg("输入你的回答")}
        className="rounded-[10px] border border-line-default bg-canvas px-3 py-2 text-ui text-ink outline-none placeholder:text-subtle focus:border-line-strong" />}
    </div>;
  };

  const quiet = "rounded-[9px] px-3 py-1.5 text-ui text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50";
  return <Frame title={title} icon={<HarnessIcon id={harness} size={15} className="shrink-0" />} agentId={request.agentId}
    decisionReason={request.decisionReason} focus={!optional && !typing} onKeyDown={onKeyDown}
    aside={paged && fields.length > 1 && <span className="text-ui-sm font-normal tabular-nums text-muted">{page + 1} / {fields.length}</span>}>
    {!(optional && collapsed) && <div ref={root} className="contents">
      <div className="-mx-1 max-h-[min(46vh,420px)] overflow-y-auto px-1">
        {question.message && <div className="mb-3 text-ui text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{question.message}</div>}
        {paged ? current && renderField(current) : <div className="flex flex-col gap-4">{fields.map(renderField)}</div>}
      </div>
      <div className="flex items-center justify-end gap-1.5" data-action>
        <button type="button" disabled={submitting} onClick={() => send({ action: question.source === "acp" ? "decline" : "cancel" })}
          className={quiet}>{question.source === "acp" ? msg("拒绝") : msg("跳过")}</button>
        {question.source === "acp" && <button type="button" disabled={submitting} onClick={() => send({ action: "cancel" })} className={quiet}>{msg("取消")}</button>}
        {page > 0 && <button type="button" onClick={() => setPage(value => value - 1)} className={quiet}>{msg("上一题")}</button>}
        <button type="button" disabled={!ready || submitting} onClick={advance}
          className="rounded-[9px] bg-accent px-3.5 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-40">
          {!last ? msg("下一题") : idle && question.asyncMessage ? msg("发送并继续") : msg("提交")}</button>
      </div>
    </div>}
  </Frame>;
}

function optionRowClass(active: boolean): string {
  return `flex w-full min-w-0 items-start gap-2.5 rounded-[10px] border px-3 py-2 text-left transition-colors ${
    active ? "border-line-strong bg-hover" : "border-line hover:bg-hover focus-within:border-line-strong"}`;
}

function OptionMark({ active, multiple }: { active: boolean; multiple: boolean }) {
  return <span aria-hidden="true" className={`mt-[2px] flex size-[15px] shrink-0 items-center justify-center border transition-colors ${
    multiple ? "rounded-[4px]" : "rounded-full"} ${active ? "border-accent bg-accent text-accent-ink" : "border-line-strong"}`}>
    {active && (multiple ? <IconCheck size={10} /> : <span className="size-[5px] rounded-full bg-accent-ink" />)}
  </span>;
}

function OptionRow({ active, multiple, label, description, hint, onClick }: {
  active: boolean; multiple: boolean; label: string; description?: string; hint?: number; onClick: () => void;
}) {
  return <button type="button" data-option role={multiple ? "checkbox" : "radio"} aria-checked={active} onClick={onClick}
    className={`${optionRowClass(active)} outline-none focus-visible:border-line-strong`}>
    <OptionMark active={active} multiple={multiple} />
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <span className="block text-ui text-ink">{label}</span>
      {description && <span className="mt-0.5 block text-ui-sm text-muted">{description}</span>}
    </span>
    {hint !== undefined && <span aria-hidden="true" className="mt-px shrink-0 text-ui-xs tabular-nums text-subtle">{hint}</span>}
  </button>;
}

function PlanDock({ request }: { request: PermissionRequest }) {
  const [note, setNote] = useState("");
  const { target, respond } = useDecision();
  const isSideChat = Boolean(target.threadId);
  const [typing] = useState(() => (isSideChat ? isUserTyping() : false));
  const plan = String(request.input.plan ?? "");
  const approve = () => void respond(request.requestId, { behavior: "allow", updatedInput: request.input }, false);
  const keepPlanning = () =>
    void respond(
      request.requestId,
      { behavior: "deny", message: note.trim() ? `请继续完善计划：${note.trim()}` : "请继续完善计划。" },
      false,
    );
  useDockKeys(approve, keepPlanning, !isSideChat);

  return (
    <Frame
      title={msg("计划待批准")}
      agentId={request.agentId}
      decisionReason={request.decisionReason}
      focus={!isSideChat || !typing}
      onKeyDown={isSideChat ? (event) => handleLocalDockKey(event, approve, keepPlanning) : undefined}
    >
      <div className="max-h-72 overflow-auto rounded-[10px] border border-line bg-surface px-3.5 py-2.5">
        <Markdown text={plan} />
      </div>
      <input
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder={msg("补充说明（可选）")}
        className="rounded-[9px] border border-line-default bg-canvas px-3 py-1.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-line-strong"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={keepPlanning}
          className="rounded-[9px] border border-line-default bg-surface-2 px-3 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-hover"
        >
          {msg("继续完善")}
        </button>
        <button
          type="button"
          onClick={approve}
          className="rounded-[9px] bg-accent px-3 py-1.5 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90"
        >
          {msg("批准并开始")}
        </button>
      </div>
    </Frame>
  );
}

function useDockKeys(allow: () => void, deny: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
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
  }, [allow, deny, enabled]);
}
