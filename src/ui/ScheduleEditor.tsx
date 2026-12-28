import { useEffect, useRef, useState } from "react";
import { findScheduleTargetTab, rejectsImages, useApp, type TabState } from "../app-store";
import { bridge } from "../bridge";
import { ACP_TURBO_MODE, HARNESSES } from "../harness";
import { msg, uiLanguage, useUiLanguage } from "../locale";
import { routerPath } from "../router/ledger";
import {
  dateInput,
  isSessionSchedule,
  localTime,
  nextOccurrence,
  scheduleAttachmentIssue,
  supportsScheduling,
  timeInput,
  validInput,
  WEEKDAYS,
  type ScheduleInput,
  type ScheduledMessage,
  type ScheduleRule,
  type ScheduleTarget,
} from "../schedule";
import {
  isScheduleTargetAvailable,
  resolveScheduleTargetTitle,
  saveSchedule,
  useSchedules,
} from "../scheduled-messages";
import { isWorkspaceCatalogHarness } from "../settings";
import { HarnessIcon, IconClock, IconX } from "./Icons";
import { isImeComposing } from "./ime";
import { scheduleFileReferences, useScheduleAttachments } from "./ScheduleAttachments";
import { ScheduleRuntimePicker, ScheduleRuntimeSummary, scheduleRuntime } from "./ScheduleRuntimePicker";
import { SelectionThumb } from "./SelectionMotion";
import { useNow } from "./use-now";
import { collectKnownProjects, projectFolderName, WorkspacePicker } from "./WorkspacePicker";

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

export function initialScheduleCwd(
  candidates: Array<string | null | undefined>,
): string {
  return candidates.find(path => !!path && !routerPath(path)) ?? "";
}

export type ScheduleSeed = Partial<ScheduleInput>;

export function ScheduleEditor({ plan, seed, source, target, close, onSaved }: {
  plan?: ScheduledMessage;
  seed?: ScheduleSeed;
  source?: TabState;
  target?: ScheduleTarget;
  close: () => void;
  onSaved?: (input: ScheduleInput) => void;
}) {
  useUiLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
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
  const effectiveTarget = plan?.target ?? target ?? seed?.target;
  const isSessionTarget = effectiveTarget?.kind === "session";
  const [cwd, setCwd] = useState(() =>
    initialScheduleCwd([plan?.cwd, seed?.cwd, origin.cwd, ...managed, ...recent]),
  );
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
  const targetPlanProbe = effectiveTarget ? { cwd, runtime, target: effectiveTarget } : undefined;
  const liveTargetTab = useApp(s => (targetPlanProbe ? findScheduleTargetTab(s, targetPlanProbe) : undefined));
  const targetAvailable = useApp(s => (targetPlanProbe ? isScheduleTargetAvailable(targetPlanProbe, s) : true));
  const targetTitle = useApp(s => (targetPlanProbe ? resolveScheduleTargetTitle(targetPlanProbe, s) : ""));
  const effectiveRuntime = isSessionTarget && liveTargetTab
    ? scheduleRuntime(liveTargetTab.harness, cwd, liveTargetTab)
    : runtime;
  const [title, setTitle] = useState(plan?.title ?? seed?.title ?? "");
  const [message, setMessage] = useState(plan?.message ?? seed?.message ?? "");
  const [items, setItems] = useState(plan?.attachments ?? seed?.attachments ?? []);
  const imagesSupported = isSessionTarget && liveTargetTab ? !rejectsImages(liveTargetTab) : undefined;
  const attachments = useScheduleAttachments(dialog, items, setItems, effectiveRuntime.harness, imagesSupported);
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
  const unrestricted = effectiveRuntime.mode === "bypass" ||
    (effectiveRuntime.harness === "codex" && effectiveRuntime.acpConfig.mode === "full") ||
    (effectiveRuntime.harness === "kimi" && effectiveRuntime.acpConfig.mode === "auto") ||
    (effectiveRuntime.harness === "antigravity" && Object.values(effectiveRuntime.acpConfig).includes("bypass-permissions")) ||
    Object.values(effectiveRuntime.acpConfig).includes(ACP_TURBO_MODE);
  const rule: ScheduleRule = frequency === "once" ? { frequency, at: localTime(date, time) }
    : frequency === "weekly" ? { frequency, time, weekdays: days }
    : frequency === "monthly" ? { frequency, time, day }
    : { frequency, time };
  const next = nextOccurrence(rule, now);
  const resolvedTarget: ScheduleTarget | undefined = effectiveTarget
    ? {
        ...effectiveTarget,
        ...(liveTargetTab ? { tabId: liveTargetTab.id } : {}),
        ...(liveTargetTab?.chat.sessionId ? { sessionId: liveTargetTab.chat.sessionId } : {}),
        ...(targetTitle ? { title: targetTitle } : {}),
      }
    : undefined;
  const input: ScheduleInput = {
    rule,
    cwd,
    runtime: effectiveRuntime,
    message: message.trim(),
    attachments: scheduleFileReferences(items),
    title: title.trim() || (message.trim().split("\n")[0] || items[0]?.name || "").slice(0, 52),
    ...(resolvedTarget ? { target: resolvedTarget } : {}),
  };
  const hasContent = !!input.message || items.length > 0;
  const liveImageBlocked = Boolean(
    isSessionTarget && liveTargetTab && rejectsImages(liveTargetTab) && input.attachments?.some(item => item.kind === "image"),
  );
  const attachmentIssue = !attachments.pending
    ? (liveImageBlocked ? msg("此运行环境不支持图片") : scheduleAttachmentIssue(effectiveRuntime.harness, input.attachments))
    : undefined;
  const issue = storageError ? msg("无法读写定时消息，已停止自动发送")
    : isSessionTarget && !targetAvailable ? msg("暂时找不到原会话，可能已被移除")
    : !cwd || routerPath(cwd) ? msg("请先选择一个项目文件夹")
    : frequency === "weekly" && !days.length ? msg("请至少选择一天")
    : next === null || saveError === "past" ? msg("请选择有效的未来时间")
    : attachmentIssue ? attachmentIssue
    : hasContent && !attachments.pending && !validInput(input) ? msg("此命令需要在会话中手动执行")
    : saveError === "storage" ? msg("无法保存，请检查发送时间和本地存储空间") : null;
  const canSubmit = !saving && !attachments.pending && ready && hasContent &&
    !(issue && saveError !== "storage") && (!unrestricted || approved);
  const isWorkdays = days.length === 5 && !days.includes(0) && !days.includes(6);

  useEffect(() => {
    setSaveError(null);
  }, [title, message, cwd, frequency, date, time, days, day, runtime, items]);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    messageRef.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);

  const updateCwd = (path: string) => {
    if (isSessionTarget) return;
    if (path !== cwd) setApproved(false);
    if (path !== cwd && isWorkspaceCatalogHarness(runtime.harness)) setRuntime(scheduleRuntime(runtime.harness, path));
    setCwd(path);
  };
  const submit = async () => {
    if (!canSubmit) return;
    const currentNow = Date.now();
    if (nextOccurrence(rule, currentNow) === null) {
      setSaveError("past");
      return;
    }
    setSaving(true);
    try {
      if (!await saveSchedule(input, plan?.id)) {
        setSaving(false);
        setSaveError(nextOccurrence(rule, Date.now()) === null ? "past" : "storage");
        return;
      }
      onSaved?.(input);
      close();
    } catch {
      setSaving(false);
      setSaveError("storage");
    }
  };

  const frequencyOptions = [
    ["once", msg("仅一次")], ["daily", msg("每天")], ["weekly", msg("每周")], ["monthly", msg("每月")],
  ] as const;
  const heading = plan ? msg("编辑定时消息") : isSessionTarget ? msg("定时发送到当前会话") : msg("新建定时消息");
  const footerHint = isSessionSchedule(input)
    ? (effectiveRuntime.harness === "antigravity"
      ? msg("Helm 会按本机时间自动发送到此 Antigravity 会话，使用其额度。会话忙碌时将等待当前轮结束后发出，请保持 Helm 运行。")
      : msg("按本机时间发送到此会话。会话忙碌时将等待当前轮结束后发出，请保持 Helm 运行。"))
    : (effectiveRuntime.harness === "antigravity"
      ? msg("Helm 会按本机时间自动发送到新的 Antigravity 会话，使用其额度。请保持 Helm 运行，错过多次只补发一次。")
      : msg("按本机时间在新会话中发送。请保持 Helm 运行，错过多次只补发一次。"));

  return (
    <dialog ref={dialog} aria-label={heading} aria-modal="true"
      data-queued-edit-drop="schedule"
      onPaste={attachments.onPaste}
      onDragEnter={attachments.onDragEnter}
      onDragOver={attachments.onDragOver}
      onDragLeave={attachments.onDragLeave}
      onDrop={attachments.onDrop}
      onCancel={event => { event.preventDefault(); if (!saving) close(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (!isImeComposing(event) && (event.metaKey || event.ctrlKey) && event.key === "Enter" && canSubmit) {
          event.preventDefault();
          void submit();
        }
      }}
      className="helm-modal-panel m-auto w-[640px] max-w-[94vw] overflow-hidden rounded-2xl border border-line bg-surface p-0 text-ink shadow-2xl backdrop:bg-black/25">
      <div inert={saving} className="flex max-h-[min(700px,90vh)] flex-col text-ui">
        <header className="flex shrink-0 items-center gap-2.5 border-b border-line px-5 py-3.5">
          <IconClock size={17} className="shrink-0 text-muted" />
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight">{heading}</h2>
          <button type="button" title={msg("关闭 (Esc)")} aria-label={msg("关闭")} onClick={close}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink">
            <IconX size={16} />
          </button>
        </header>

        <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {isSessionTarget ? (
              <div className="min-w-0 space-y-1.5">
                <span className="block text-ui-sm font-medium text-muted">{msg("目标会话")}</span>
                <div
                  title={`${targetTitle}${cwd ? ` · ${cwd}` : ""}`}
                  className="drawer-field flex h-9 w-full items-center gap-2 px-3 text-ui"
                >
                  <HarnessIcon id={effectiveRuntime.harness} size={14} className="shrink-0" />
                  <span className="min-w-0 truncate font-medium text-ink">{targetTitle}</span>
                  {cwd && <span className="shrink-0 truncate text-ui-sm text-muted">· {projectFolderName(cwd)}</span>}
                </div>
              </div>
            ) : (
              <div className="min-w-0 space-y-1.5">
                <label htmlFor="schedule-workspace" className="block text-ui-sm font-medium text-muted">{msg("工作区")}</label>
                <WorkspacePicker
                  id="schedule-workspace"
                  className="w-full"
                  selectedCwd={cwd || null}
                  projects={projects}
                  align="left"
                  placement="bottom"
                  triggerClassName="drawer-field flex h-9 w-full items-center gap-2 px-3 text-left text-ui font-medium outline-none"
                  onSelect={updateCwd}
                  onPickOther={async () => { const path = await bridge.pickDirectory(); if (path) updateCwd(path); }}
                />
              </div>
            )}
            <div className="min-w-0 space-y-1.5">
              <label htmlFor="schedule-title" className="block text-ui-sm font-medium text-muted">{msg("标题")}</label>
              <input id="schedule-title" value={title} onChange={e => setTitle(e.target.value)} maxLength={120}
                placeholder={msg("可选，默认使用消息首行")}
                className="drawer-field block h-9 w-full px-3 text-ui outline-none placeholder:text-subtle" />
            </div>
          </div>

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
                  onChange={e => setDate(e.target.value)} className="drawer-field h-[34px] px-2.5 tabular-nums outline-none" />
              )}
              {frequency === "monthly" && (
                <select value={day} aria-label={msg("每月发送日期")} onChange={e => setDay(Number(e.target.value))}
                  className="drawer-field h-[34px] px-2.5 outline-none">
                  {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{msg("每月 {day} 日", { day: i + 1 })}</option>)}
                </select>
              )}
              <input type="time" aria-label={msg("时间")} value={time} onChange={e => setTime(e.target.value)}
                className="drawer-field h-[34px] px-2.5 tabular-nums outline-none" />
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
                <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-line" />
                <button type="button" aria-pressed={isWorkdays} onClick={() => setDays([1, 2, 3, 4, 5])}
                  className="h-7 rounded-lg px-2.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink aria-pressed:bg-blue-soft aria-pressed:font-medium aria-pressed:text-blue">
                  {msg("工作日")}
                </button>
              </div>
            )}
            {frequency === "monthly" && day >= 29 &&
              <p className="text-ui-sm text-muted">{msg("当月没有这一天时，在当月最后一天发送。")}</p>}
          </fieldset>

          <div className="space-y-1.5">
            <label htmlFor="schedule-message" className="block text-ui-sm font-medium text-muted">{msg("消息内容")}</label>
            <div className={`drawer-field rounded-xl p-2 transition-colors ${attachments.dragging ? "!border-blue/60 ring-2 ring-blue/15" : ""}`}>
              {attachments.strip}
              <textarea ref={messageRef} id="schedule-message" value={message} onChange={e => setMessage(e.target.value)}
                className="block min-h-[108px] w-full resize-y bg-transparent px-1.5 py-1 text-[14px] leading-relaxed outline-none placeholder:text-subtle"
                rows={items.length ? 3 : 4} placeholder={msg("例如，检查最近 24 小时的提交，列出潜在问题和修复建议。")} />
              <div className="mt-1.5 flex items-center gap-1 border-t border-line/60 pt-1.5">
                {attachments.picker}
                <div className="min-w-0 flex-1">
                  {isSessionTarget ? (
                    <ScheduleRuntimeSummary runtime={effectiveRuntime} cwd={cwd} liveTab={liveTargetTab} />
                  ) : (
                    <ScheduleRuntimePicker runtime={runtime} cwd={cwd}
                      onChange={next => { setRuntime(next); setApproved(false); }} />
                  )}
                </div>
              </div>
            </div>
            {attachments.error && !attachmentIssue && <p role="alert" className="text-ui-sm text-danger">{attachments.error}</p>}
          </div>

          {unrestricted && (
            <label className="flex cursor-pointer items-center gap-2.5 rounded-xl bg-warn-soft/75 px-3 py-2.5 text-ui-sm text-warn">
              <input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />
              <span>{msg("我允许此消息每次运行时使用完全访问权限")}</span>
            </label>
          )}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3.5">
          <div className="min-w-0 flex-1 space-y-0.5 text-ui-sm">
            {issue ? <p role="alert" className="font-medium text-danger">{issue}</p> :
              <p className="font-medium tabular-nums">{plan?.status === "paused" ? msg("保存后仍保持暂停") :
                msg("下次发送：{time}", { time: scheduleDate(next!) })}</p>}
            <p className="text-ui-xs leading-relaxed text-muted">{footerHint}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={close}
              className="h-8 rounded-lg px-3 text-ui text-muted transition-colors hover:bg-hover hover:text-ink">{msg("取消")}</button>
            <button type="button" onClick={submit} disabled={!canSubmit}
              className="h-8 rounded-lg bg-accent px-4 text-ui font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-40">
              {saving ? msg("保存中…") : plan ? msg("保存") : msg("定时发送")}
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
