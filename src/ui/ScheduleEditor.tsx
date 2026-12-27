import { useEffect, useRef, useState } from "react";
import { useApp, type TabState } from "../app-store";
import { bridge } from "../bridge";
import { ACP_TURBO_MODE, HARNESSES } from "../harness";
import { msg, uiLanguage, useUiLanguage } from "../locale";
import { routerPath } from "../router/ledger";
import {
  dateInput, localTime, nextOccurrence, scheduleAttachmentIssue, supportsScheduling, timeInput, validInput, WEEKDAYS,
  type ScheduleInput, type ScheduledMessage, type ScheduleRule,
} from "../schedule";
import { saveSchedule, useSchedules } from "../scheduled-messages";
import { isWorkspaceCatalogHarness } from "../settings";
import { IconClock, IconX } from "./Icons";
import { scheduleFileReferences, useScheduleAttachments } from "./ScheduleAttachments";
import { ScheduleRuntimePicker, scheduleRuntime } from "./ScheduleRuntimePicker";
import { SelectionThumb } from "./SelectionMotion";
import { useNow } from "./use-now";
import { collectKnownProjects, WorkspacePicker } from "./WorkspacePicker";

export function scheduleDate(at: number) {
  return new Date(at).toLocaleString(uiLanguage(), {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function weekday(day: number) {
  return new Date(2024, 0, 7 + day).toLocaleDateString(uiLanguage(), { weekday: "short" });
}

export function ruleLabel(rule: ScheduleRule) {
  switch (rule.frequency) {
    case "once": return msg("仅一次");
    case "daily": return msg("每天") + " " + rule.time;
    case "weekly": return (rule.weekdays.length === 5 && !rule.weekdays.includes(0) && !rule.weekdays.includes(6)
      ? msg("工作日") : WEEKDAYS.filter(day => rule.weekdays.includes(day)).map(weekday).join("、")) + " " + rule.time;
    case "monthly": return msg("每月 {day} 日", { day: rule.day }) + " " + rule.time;
  }
}

export type ScheduleSeed = Partial<ScheduleInput>;

export function ScheduleEditor({ plan, seed, source, close, onSaved }: {
  plan?: ScheduledMessage;
  seed?: ScheduleSeed;
  source?: TabState;
  close: () => void;
  onSaved?: (input: ScheduleInput) => void;
}) {
  useUiLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const now = useNow(10_000);
  const ready = useSchedules(s => s.ready);
  const storageError = useSchedules(s => s.storageError);
  const recent = useApp(s => s.recentProjects);
  const managed = useApp(s => s.workspace.managedProjects);
  const sessions = useApp(s => s.sessions);
  const [origin] = useState(() => {
    const state = useApp.getState();
    return source ?? (state.activeTabId ? state.tabs[state.activeTabId] : undefined) ?? state.welcomeTab;
  });
  const [cwd, setCwd] = useState(plan?.cwd ?? seed?.cwd ?? (origin.cwd || managed[0] || recent[0] || ""));
  const projects = collectKnownProjects(recent, managed, sessions.map(item => item.cwd), cwd).filter(path => !routerPath(path));
  const [runtime, setRuntime] = useState(() => {
    if (plan) return plan.runtime;
    if (seed?.runtime) return seed.runtime;
    const state = useApp.getState();
    const harness = supportsScheduling(origin.harness) ? origin.harness :
      HARNESSES.find(item => supportsScheduling(item.id) && (
        item.id === "claude"
          ? state.guardEnabled === true || Boolean(state.localClaudeBin)
          : state.harnessStatuses[item.id]?.installed
      ))?.id ?? "claude";
    return scheduleRuntime(harness, cwd, origin);
  });
  const [title, setTitle] = useState(plan?.title ?? seed?.title ?? "");
  const [message, setMessage] = useState(plan?.message ?? seed?.message ?? "");
  const [items, setItems] = useState(plan?.attachments ?? seed?.attachments ?? []);
  const attachments = useScheduleAttachments(dialog, items, setItems, runtime.harness);
  const [saving, setSaving] = useState(false);
  const original = plan?.rule ?? seed?.rule;
  const [initial] = useState(() => new Date(original?.frequency === "once" && (original.at > now || !!seed?.rule)
    ? original.at : Math.ceil((now + 3_600_000) / 300_000) * 300_000));
  const [frequency, setFrequency] = useState<ScheduleRule["frequency"]>(original?.frequency ?? "once");
  const [date, setDate] = useState(dateInput(initial));
  const [time, setTime] = useState(original && original.frequency !== "once" ? original.time : timeInput(initial));
  const [days, setDays] = useState(original?.frequency === "weekly" ? original.weekdays : [initial.getDay()]);
  const [day, setDay] = useState(original?.frequency === "monthly" ? original.day : initial.getDate());
  const [saveError, setSaveError] = useState<"past" | "storage" | null>(null);
  const [approved, setApproved] = useState(false);
  const unrestricted = runtime.mode === "bypass" ||
    (runtime.harness === "codex" && runtime.acpConfig.mode === "full") ||
    (runtime.harness === "kimi" && runtime.acpConfig.mode === "auto") ||
    (runtime.harness === "antigravity" && Object.values(runtime.acpConfig).includes("bypass-permissions")) ||
    Object.values(runtime.acpConfig).includes(ACP_TURBO_MODE);
  const rule: ScheduleRule = frequency === "once" ? { frequency, at: localTime(date, time) }
    : frequency === "weekly" ? { frequency, time, weekdays: days }
    : frequency === "monthly" ? { frequency, time, day }
    : { frequency, time };
  const next = nextOccurrence(rule, now);
  const input = {
    rule, cwd, runtime, message: message.trim(), attachments: scheduleFileReferences(items),
    title: title.trim() || (message.trim().split("\n")[0] || items[0]?.name || "").slice(0, 52),
  };
  const hasContent = !!input.message || items.length > 0;
  const attachmentIssue = !attachments.pending && scheduleAttachmentIssue(runtime.harness, input.attachments);
  const issue = storageError ? msg("无法读写定时消息，已停止自动发送")
    : !cwd || routerPath(cwd) ? msg("请先选择一个项目文件夹")
    : frequency === "weekly" && !days.length ? msg("请至少选择一天")
    : next === null || saveError === "past" ? msg("请选择有效的未来时间")
    : attachmentIssue ? attachmentIssue
    : hasContent && !attachments.pending && !validInput(input) ? msg("此命令需要在会话中手动执行")
    : saveError === "storage" ? msg("无法保存，请检查发送时间和本地存储空间") : null;

  useEffect(() => {
    setSaveError(null);
  }, [title, message, cwd, frequency, date, time, days, day, runtime, items]);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const updateCwd = (path: string) => {
    if (path !== cwd) setApproved(false);
    if (path !== cwd && isWorkspaceCatalogHarness(runtime.harness)) setRuntime(scheduleRuntime(runtime.harness, path));
    setCwd(path);
  };
  const submit = async () => {
    const currentNow = Date.now();
    if (nextOccurrence(rule, currentNow) === null) {
      setSaveError("past");
      return;
    }
    setSaving(true);
    if (!await saveSchedule(input, plan?.id)) {
      setSaving(false);
      setSaveError(nextOccurrence(rule, Date.now()) === null ? "past" : "storage");
      return;
    }
    onSaved?.(input);
    close();
  };

  const frequencyOptions = [
    ["once", msg("仅一次")], ["daily", msg("每天")], ["weekly", msg("每周")], ["monthly", msg("每月")],
  ] as const;
  const heading = plan ? msg("编辑定时消息") : msg("新建定时消息");
  return (
    <dialog ref={dialog} aria-label={heading} aria-modal="true"
      data-queued-edit-drop="schedule" onPaste={attachments.onPaste} onDrop={attachments.onDrop}
      onCancel={event => { event.preventDefault(); if (!saving) close(); }}
      onKeyDown={event => event.stopPropagation()}
      className="helm-modal-panel m-auto w-[660px] max-w-[94vw] rounded-2xl border border-line bg-surface text-ink shadow-2xl backdrop:bg-black/25">
      <div inert={saving} className="max-h-[94vh] space-y-4 overflow-y-auto p-5 text-ui">
        <header className="flex items-center gap-2">
          <IconClock size={18} className="text-muted" />
          <h2 className="flex-1 text-[16px] font-semibold">{heading}</h2>
          <button type="button" aria-label={msg("关闭")} onClick={close}
            className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-ink"><IconX /></button>
        </header>
        <label className="block space-y-1.5">
          <span className="text-ui-sm font-medium text-muted">{msg("标题")}</span>
          <input value={title} onChange={e => setTitle(e.target.value)} maxLength={120}
            placeholder={msg("可选，默认使用消息首行")} className="drawer-field block h-9 w-full px-3 outline-none" />
        </label>
        <fieldset className="space-y-2">
          <legend className="mb-1.5 text-ui-sm font-medium text-muted">{msg("发送时间")}</legend>
          <div className="flex flex-wrap items-center gap-2">
            <div className="seg-track p-[3px]">
              <SelectionThumb value={frequency} />
              {frequencyOptions.map(([id, label]) => (
                <button key={id} type="button" aria-pressed={frequency === id} onClick={() => setFrequency(id)}
                  className={`h-7 rounded-[7px] px-3 text-ui-sm font-medium ${frequency === id ? "seg-thumb" : "text-muted"}`}>
                  {label}
                </button>
              ))}
            </div>
            {frequency === "once" && (
              <input type="date" aria-label={msg("日期")} value={date} min={dateInput(new Date(now))}
                onChange={e => setDate(e.target.value)} className="drawer-field h-[34px] px-2 tabular-nums outline-none" />
            )}
            {frequency === "monthly" && (
              <select value={day} aria-label={msg("每月发送日期")} onChange={e => setDay(Number(e.target.value))}
                className="drawer-field h-[34px] px-2 outline-none">
                {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{msg("每月 {day} 日", { day: i + 1 })}</option>)}
              </select>
            )}
            <input type="time" aria-label={msg("时间")} value={time} onChange={e => setTime(e.target.value)}
              className="drawer-field h-[34px] px-2 tabular-nums outline-none" />
          </div>
          {frequency === "weekly" && (
            <div className="flex flex-wrap items-center gap-1.5">
              {WEEKDAYS.map(item => (
                <button type="button" key={item} aria-pressed={days.includes(item)}
                  onClick={() => setDays(prev => prev.includes(item) ? prev.filter(d => d !== item) : [...prev, item])}
                  className="h-7 min-w-9 rounded-lg px-2 text-ui-sm text-muted transition-colors hover:bg-hover aria-pressed:bg-blue-soft aria-pressed:font-medium aria-pressed:text-blue">
                  {weekday(item)}
                </button>
              ))}
              <button type="button" onClick={() => setDays([1, 2, 3, 4, 5])}
                className="ml-1 rounded-lg px-2 py-1 text-ui-sm text-muted hover:bg-hover hover:text-ink">{msg("工作日")}</button>
            </div>
          )}
          {frequency === "monthly" && day >= 29 &&
            <p className="text-ui-sm text-muted">{msg("当月没有这一天时，在当月最后一天发送。")}</p>}
        </fieldset>

        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <label htmlFor="schedule-message" className="flex-1 text-ui-sm font-medium text-muted">{msg("消息内容")}</label>
            {attachments.picker}
            <WorkspacePicker selectedCwd={cwd} projects={projects} align="right" placement="bottom" onSelect={updateCwd}
              onPickOther={async () => { const path = await bridge.pickDirectory(); if (path) updateCwd(path); }} />
          </div>
          <div className="drawer-field p-2">
            {attachments.strip}
            <textarea id="schedule-message" autoFocus value={message} onChange={e => setMessage(e.target.value)}
              className="block min-h-24 w-full resize-y bg-transparent px-1.5 py-1 text-[14px] leading-relaxed outline-none"
              rows={items.length ? 3 : 5} placeholder={msg("例如，检查最近 24 小时的提交，列出潜在问题和修复建议。")} />
            <ScheduleRuntimePicker runtime={runtime} cwd={cwd}
              onChange={next => { setRuntime(next); setApproved(false); }} />
          </div>
          {attachments.error && !attachmentIssue && <p role="alert" className="mt-1 text-ui-sm text-danger">{attachments.error}</p>}
        </div>
        {unrestricted && (
          <label className="flex items-center gap-2 text-ui-sm text-warn">
            <input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />
            {msg("我允许此消息每次运行时使用完全访问权限")}
          </label>
        )}
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0 space-y-1 text-ui-sm">
            {issue ? <p role="alert" className="text-danger">{issue}</p> :
              <p className="font-medium">{plan?.status === "paused" ? msg("保存后仍保持暂停") :
                msg("下次发送：{time}", { time: scheduleDate(next!) })}</p>}
            <p className="leading-relaxed text-muted">{runtime.harness === "antigravity"
              ? msg("Helm 会按本机时间自动发送到新的 Antigravity 会话，使用其额度。请保持 Helm 运行，错过多次只补发一次。")
              : msg("按本机时间在新会话中发送。请保持 Helm 运行，错过多次只补发一次。")}</p>
          </div>
          <div className="flex shrink-0 gap-2">
            <button type="button" onClick={close} className="h-8 rounded-lg px-3 text-muted hover:bg-hover hover:text-ink">{msg("取消")}</button>
            <button type="button" onClick={submit}
              disabled={saving || attachments.pending || !ready || !hasContent || !!(issue && saveError !== "storage") || (unrestricted && !approved)}
              className="h-8 rounded-lg bg-accent px-4 font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-40">
              {plan ? msg("保存") : msg("定时发送")}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
