import { localizeBackendMessage } from "../bridge/localize";
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import type { Block } from "../chat/types";
import { msg, useUiLanguage } from "../locale";
import { translationTarget } from "../translation/config";
import {
  peekCachedTranslation,
  targetCacheKey,
  TranslationStream,
  type TranslationView,
} from "../translation/stream";

export const TranslationVisible = createContext(true);

const TRANSLATING_INDICATOR_DELAY_MS = 220;

function compactErrorLabel(message: string): string {
  if (message.includes("频繁")) return msg("请求过于频繁");
  if (message.includes("超时")) return msg("翻译超时");
  if (message.includes("无法连接") || message.includes("网络")) return msg("网络连接失败");
  if (message.includes("ClaudeGuard") || message.includes("闸门")) return msg("代理未就绪");
  if (message.includes("暂不支持")) return msg("暂不支持此语言");
  if (message.includes("无法识别")) return msg("无法识别语言");
  if (message.includes("语言资源")) return msg("语言资源未就绪");
  if (message.includes("拒绝")) return msg("服务拒绝请求");
  message = localizeBackendMessage(message);
  if (message.length > 16) return message.slice(0, 15) + "…";
  return message;
}

export const ThinkingContent = memo(function ThinkingContent({
  block, caret, variant = "main", allowTranslation = true, schedule,
}: {
  block: Extract<Block, { kind: "thinking" }>;
  caret: boolean;
  variant?: "main" | "embedded" | "side";
  allowTranslation?: boolean;
  schedule?: { active: boolean; priority: number };
}) {
  const lang = useUiLanguage();
  const visible = useContext(TranslationVisible);
  const settings = useApp(state => state.settings.translation);
  const profile = useApp(state => settings.provider === "custom"
    ? state.provider?.profiles.find(p => p.id === settings.profileId) : undefined);
  const hidden = useApp(state => state.tasksOpen || state.settingsOpen || state.switchingGuard);
  const active = visible && allowTranslation && !hidden && !!block.text;
  const rawTarget = useMemo(() => active ? translationTarget(settings, profile) : null, [active, settings, profile, lang]);
  const targetKey = rawTarget ? targetCacheKey(rawTarget) : "";
  const targetRef = useRef(rawTarget);
  targetRef.current = rawTarget;

  const [original, setOriginal] = useState(false);
  const [retryState, setRetryState] = useState({ count: 0, prompt: false });
  const [viewState, setViewState] = useState<{ key: string; view: TranslationView }>();
  const [showTranslating, setShowTranslating] = useState(false);
  const [activatedKey, setActivatedKey] = useState("");
  const stream = useRef<TranslationStream | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const scheduleActive = schedule === undefined || schedule.active;
  const schedulePriority = schedule?.priority ?? 0;
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const streamEnabled = !!targetKey && (schedule === undefined || scheduleActive || activatedKey === targetKey);

  useEffect(() => {
    if (schedule === undefined) return;
    if (!targetKey) {
      if (activatedKey) setActivatedKey("");
      return;
    }
    if (scheduleActive && activatedKey !== targetKey) {
      setActivatedKey(targetKey);
    }
  }, [schedule === undefined, scheduleActive, targetKey, activatedKey]);

  useEffect(() => {
    setViewState(undefined);
    const target = targetRef.current;
    if (!streamEnabled || !targetKey || !target) return;
    const key = targetKey;
    const initialSchedule = scheduleRef.current;
    const current = new TranslationStream(target, next => setViewState({ key, view: next }), {
      allowDownloadPrompt: retryState.prompt,
      ...(initialSchedule
        ? { priority: initialSchedule.priority, suspended: !initialSchedule.active }
        : {}),
    });
    stream.current = current;
    return () => {
      current.cancel();
      stream.current = null;
    };
  }, [streamEnabled, targetKey, retryState]);

  useEffect(() => {
    const current = stream.current;
    // Skip effects cleaned up before this commit settles (including StrictMode remounts).
    if (current) queueMicrotask(() => {
      if (stream.current === current) current.update(block.text, block.done);
    });
  }, [streamEnabled, targetKey, retryState, block.text, block.done]);

  useEffect(() => {
    if (schedule === undefined || !stream.current) return;
    stream.current.setSchedule({
      priority: schedulePriority,
      suspended: !scheduleActive,
    });
  }, [schedule === undefined, scheduleActive, schedulePriority]);

  const activeView = viewState?.key === targetKey ? viewState.view : undefined;
  // Synchronously read completed block cache on mount/tab switch to eliminate first-frame flash.
  const cached = rawTarget && block.done && !activeView ? peekCachedTranslation(rawTarget, block.text) : undefined;
  const result = rawTarget && activeView && block.text.startsWith(activeView.source)
    ? activeView
    : cached !== undefined
      ? { source: block.text, text: cached, translating: false, translated: cached !== block.text }
      : undefined;

  const translated = !!result && (result.translated ?? result.source !== result.text);
  const translating = !!result?.translating;
  const downloading = !!result?.downloading;
  const error = result?.error;

  useEffect(() => {
    if (!translating || downloading || error) {
      setShowTranslating(false);
      return;
    }
    const timer = setTimeout(() => setShowTranslating(true), TRANSLATING_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [translating, downloading, error]);

  const text = translated && !original
    ? result.text + block.text.slice(result.source.length)
    : block.text;
  const pendingFirstTranslation = showTranslating && !translated && !original && !error && !downloading;

  useEffect(() => {
    if (variant === "embedded" || block.done || !pinned.current) return;
    const el = body.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, block.done, variant]);

  const showHeader = translated || showTranslating || downloading || !!error;
  const action = "select-none rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink";
  const style = variant === "side"
    ? `mt-1.5 ml-1 border-l border-line/70 pl-3 text-[12.5px] leading-[1.6] ${block.done ? "" : "max-h-[180px] overflow-y-auto pr-1"}`
    : `text-ui leading-[1.65] ${variant === "embedded" ? "" : "mt-1.5 ml-1 max-h-[min(320px,40vh)] overflow-y-auto border-l border-line/70 pl-3 pr-1"}`;

  return (
    <>
      {showHeader && (
        <div className="flex w-full items-center justify-end gap-1.5 pb-0.5">
          {downloading ? (
            <>
              <span className="status-shimmer select-none text-ui-xs">{msg("语言包下载中…")}</span>
              <button
                type="button"
                className={action}
                title={msg("系统正在后台下载 Apple 翻译语言包，完成后会自动开始翻译；点击可查看系统下载进度")}
                onClick={() => setRetryState(prev => ({ count: prev.count + 1, prompt: true }))}
              >
                {msg("查看进度")}
              </button>
            </>
          ) : error ? (
            <>
              <span className="select-none text-ui-xs text-muted/80" title={localizeBackendMessage(error)}>
                {translated ? msg("部分未译 · {error}", { error: compactErrorLabel(error) }) : compactErrorLabel(error)}
              </span>
              <button
                type="button"
                className={action}
                title={localizeBackendMessage(error)}
                onClick={() => setRetryState(prev => ({
                  count: prev.count + 1,
                  prompt: rawTarget?.provider === "apple",
                }))}
              >
                {msg("重试")}
              </button>
              {translated && (
                <button type="button" className={action} onClick={() => setOriginal(value => !value)}>
                  {original ? msg("查看译文") : msg("查看原文")}
                </button>
              )}
            </>
          ) : translated ? (
            <>
              {showTranslating && !original && (
                <span className="status-shimmer select-none text-ui-xs">{msg("翻译中…")}</span>
              )}
              <button type="button" className={action} onClick={() => setOriginal(value => !value)}>
                {original ? msg("查看译文") : msg("查看原文")}
              </button>
            </>
          ) : showTranslating ? (
            <span className="status-shimmer select-none text-ui-xs">{msg("翻译中…")}</span>
          ) : null}
        </div>
      )}
      <div
        ref={body}
        onScroll={event => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className={`w-full min-w-0 select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-muted transition-opacity duration-200 ease-out ${pendingFirstTranslation ? "opacity-75" : "opacity-100"} ${style} ${caret && !block.done ? "streaming-caret" : ""}`}
      >
        {text || msg("（无可见思考内容）")}
      </div>
    </>
  );
});
