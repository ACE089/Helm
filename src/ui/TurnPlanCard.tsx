import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useApp } from "../app-store";
import { localizeBackendMessage } from "../bridge/localize";
import type { TurnPlan } from "../chat/plan";
import { msg, useUiLanguage } from "../locale";
import { planTranslationTarget, services } from "../translation/config";
import {
  peekCachedPlanTranslation,
  planNeedsTranslation,
  translatePlan,
  type PlanTranslationResult,
} from "../translation/plan";
import {
  compactTranslationError,
  extractTranslationError,
  targetCacheKey,
} from "../translation/stream";
import { IconChevronDown, IconChevronRight } from "./Icons";
import { Markdown } from "./Markdown";
import { TimelineMark } from "./TimelineMark";

function planStepStateLabel(state: "pending" | "completed" | "in_progress" | "cancelled" | "unfinished"): string {
  switch (state) {
    case "pending": return msg("待处理");
    case "completed": return msg("已完成");
    case "in_progress": return msg("进行中");
    case "cancelled": return msg("已取消");
    case "unfinished": return msg("未完成");
  }
}

const ACTION_BTN =
  "select-none rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40";

export function TurnPlanCard({ plan, live, children }: {
  plan?: TurnPlan;
  live: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const id = useId();
  const lang = useUiLanguage();
  const settings = useApp(state => state.settings.translation);
  const profile = useApp(state => settings.provider === "custom"
    ? state.provider?.profiles.find(p => p.id === settings.profileId) : undefined);

  const target = useMemo(
    () => (plan && settings.planEnabled ? planTranslationTarget(settings, profile) : null),
    [plan, settings, profile, lang],
  );
  const targetKey = target ? targetCacheKey(target) : "";
  const planSignature = useMemo(
    () => (plan ? JSON.stringify([plan.description ?? "", ...plan.steps.map(step => step.title)]) : ""),
    [plan],
  );

  const [viewMode, setViewMode] = useState<"original" | "translated">("original");
  const [translating, setTranslating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [translatedState, setTranslatedState] = useState<{ key: string; result: PlanTranslationResult } | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const planRef = useRef(plan);
  planRef.current = plan;
  const targetRef = useRef(target);
  targetRef.current = target;

  const abortInFlight = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  useEffect(() => () => abortInFlight(), [abortInFlight]);

  useEffect(() => {
    abortInFlight();
    setViewMode("original");
    setTranslating(false);
    setDownloading(false);
    setError(null);
    setTranslatedState(null);
  }, [targetKey, settings.planEnabled, abortInFlight]);

  const runTranslate = useCallback(async (allowDownloadPrompt: boolean) => {
    const currentPlan = planRef.current;
    const currentTarget = targetRef.current;
    if (!currentPlan) return;
    if (!currentTarget) {
      if (settings.provider === "custom") {
        setError(msg("请先在设置中选择翻译模型"));
      }
      return;
    }
    if (!planNeedsTranslation(currentPlan, currentTarget.targetLanguage)) {
      setError(null);
      setDownloading(false);
      return;
    }

    const cached = peekCachedPlanTranslation(currentPlan, currentTarget);
    if (cached.complete) {
      setError(null);
      setDownloading(false);
      setTranslating(false);
      if (cached.result.changed) {
        setTranslatedState({ key: targetKey, result: cached.result });
        setViewMode("translated");
      }
      return;
    }

    abortInFlight();
    const controller = new AbortController();
    controllerRef.current = controller;
    setTranslating(true);
    setError(null);
    setDownloading(false);

    try {
      const result = await translatePlan(currentPlan, currentTarget, controller.signal, {
        allowDownloadPrompt: allowDownloadPrompt || currentTarget.provider === "apple",
      });
      if (controller.signal.aborted) return;
      if (controllerRef.current === controller) controllerRef.current = null;
      setTranslating(false);
      if (result.changed) {
        setTranslatedState({ key: targetKey, result });
        setViewMode("translated");
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (controllerRef.current === controller) controllerRef.current = null;
      setTranslating(false);
      const parsed = extractTranslationError(err);
      if (parsed.code === "translation_downloading" && currentTarget.provider === "apple") {
        setDownloading(true);
      } else {
        setError(parsed.message);
      }
    }
  }, [abortInFlight, settings.provider, targetKey]);

  // If the user is currently viewing a translated live plan and the model adds or edits a step,
  // seamlessly translate the newly added text while keeping cached steps steady.
  useEffect(() => {
    if (viewMode !== "translated" || !plan || !target || !targetKey) return;
    if (!planNeedsTranslation(plan, target.targetLanguage)) return;
    const cached = peekCachedPlanTranslation(plan, target);
    if (cached.complete) {
      if (cached.result.changed) {
        setTranslatedState({ key: targetKey, result: cached.result });
      }
      return;
    }
    void runTranslate(false);
  }, [viewMode, planSignature, targetKey, runTranslate]);

  const handleShowOriginal = useCallback(() => {
    abortInFlight();
    setTranslating(false);
    setDownloading(false);
    setError(null);
    setViewMode("original");
  }, [abortInFlight]);

  if (!plan) return children;

  const { steps, description } = plan;
  const done = steps.filter(step => step.status === "completed").length;
  const total = steps.length;
  const label = total ? msg("{done}/{total} 步", { done, total }) : msg("执行计划");
  const Chevron = open ? IconChevronDown : IconChevronRight;
  const progressColor = done === total && total > 0 ? "text-ok" : live ? "text-blue" : "text-muted";

  const activeTranslation = viewMode === "translated" && translatedState?.key === targetKey
    ? translatedState.result
    : null;
  const displayDescription = activeTranslation?.description ?? description;
  const serviceName = settings.provider === "custom"
    ? profile?.name || services.custom
    : services[settings.provider];
  const translateTooltip = target
    ? msg("翻译 · {service}", { service: serviceName })
    : msg("请先在设置中选择翻译模型");

  return (
    <div className="mb-2 min-w-0 rounded-xl border border-line bg-surface-2/40 select-text">
      <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 ${open ? "pb-1 pt-2.5" : "py-1.5"}`}>
        {children && <div className="min-w-0">{children}</div>}
        <button
          type="button"
          className="inline-flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-ui font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          {total > 0 ? (
            <>
              <span className="text-muted">{msg("执行计划")}</span>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" className={progressColor} aria-hidden="true">
                <circle cx="8" cy="8" r="6" className="opacity-20" />
                <circle cx="8" cy="8" r="6" transform="rotate(-90 8 8)" pathLength="1" strokeDasharray={`${done / total} 1`} />
              </svg>
              <span aria-live="polite" className={`tabular-nums ${progressColor}`}>{label}</span>
            </>
          ) : (
            <span aria-live="polite" className={`tabular-nums ${progressColor}`}>{label}</span>
          )}
          <Chevron size={13} className="text-muted" />
        </button>
        {open && settings.planEnabled && (
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {translating ? (
              <>
                <span
                  role="status"
                  aria-live="polite"
                  className="inline-flex select-none items-center gap-1.5 px-1.5 py-0.5 text-ui-xs text-muted"
                >
                  <span className="spinner !h-2.5 !w-2.5" aria-hidden="true" />
                  <span>{msg("翻译中")}</span>
                </span>
                {activeTranslation && (
                  <button type="button" className={ACTION_BTN} title={msg("查看原文")} onClick={handleShowOriginal}>
                    {msg("原文")}
                  </button>
                )}
              </>
            ) : downloading ? (
              <>
                <span className="status-shimmer select-none text-ui-xs">{msg("语言包下载中…")}</span>
                <button
                  type="button"
                  className={ACTION_BTN}
                  onClick={() => void runTranslate(true)}
                >
                  {msg("查看进度")}
                </button>
              </>
            ) : error ? (
              <>
                <span className="select-none text-ui-xs text-muted/80" title={localizeBackendMessage(error)}>
                  {target ? compactTranslationError(error) : msg("未配置翻译模型")}
                </span>
                {target && (
                  <button
                    type="button"
                    className={ACTION_BTN}
                    title={localizeBackendMessage(error)}
                    onClick={() => void runTranslate(target.provider === "apple")}
                  >
                    {msg("重试")}
                  </button>
                )}
                {activeTranslation && (
                  <button type="button" className={ACTION_BTN} title={msg("查看原文")} onClick={handleShowOriginal}>
                    {msg("原文")}
                  </button>
                )}
              </>
            ) : activeTranslation ? (
              <button type="button" className={ACTION_BTN} title={msg("查看原文")} onClick={handleShowOriginal}>
                {msg("原文")}
              </button>
            ) : (
              <button
                type="button"
                className={ACTION_BTN}
                title={translateTooltip}
                onClick={() => void runTranslate(false)}
              >
                {msg("翻译")}
              </button>
            )}
          </div>
        )}
      </div>
      <div hidden={!open} id={id} className="min-w-0 px-0 pb-2.5 pt-2">
        {total > 0 && (
          <div className="flex gap-1 px-3 pb-2" aria-hidden="true">
            {steps.map((step, index) => (
              <span
                key={`${index}-${step.title}`}
                className={`h-[3px] flex-1 rounded-full ${
                  step.status === "completed"
                    ? "bg-ok/70"
                    : step.status === "in_progress" && live
                      ? "bg-blue/70"
                      : step.status === "cancelled"
                        ? "bg-line-strong/60"
                        : "bg-line"
                }`}
              />
            ))}
          </div>
        )}
        {displayDescription && (total > 0 ? (
          <details className="mb-2 px-3 text-ui-sm text-muted">
            <summary className="cursor-pointer">{msg("计划说明")}</summary>
            <div className="mt-1 min-w-0"><Markdown text={displayDescription} /></div>
          </details>
        ) : (
          <div className="min-w-0 px-3 text-ui-sm text-muted">
            <Markdown text={displayDescription} />
          </div>
        ))}
        {total > 0 && (
          <ol className="flex min-w-0 flex-col text-ui leading-5">
            {steps.map(({ title, status }, index) => {
              const displayTitle = activeTranslation?.steps[title] ?? title;
              const active = status === "in_progress" && live;
              const state = status === "in_progress" && !live ? "unfinished" : status;
              const markState = status === "completed"
                ? "completed"
                : status === "cancelled"
                  ? "cancelled"
                  : active
                    ? "current"
                    : "pending";
              const showState = status === "in_progress" || status === "cancelled";
              return (
                <li
                  key={index}
                  className={`relative grid min-w-0 grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2.5 px-3 py-1.5 ${
                    active ? "bg-blue/5 font-medium text-ink" : "text-muted"
                  }`}
                >
                  {index + 1 < total && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-[-7px] left-[20px] top-[22px] w-px bg-line"
                    />
                  )}
                  <TimelineMark state={markState} className="relative z-[1]" />
                  <span className={`min-w-0 [overflow-wrap:anywhere] ${status === "cancelled" ? "line-through" : ""}`}>
                    {displayTitle}
                  </span>
                  <span className={`shrink-0 pl-2 text-ui-xs ${
                    showState
                      ? active ? "text-blue" : "text-subtle"
                      : "sr-only"
                  }`}>
                    {planStepStateLabel(state)}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}
