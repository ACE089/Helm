import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import type { Block } from "../chat/types";
import { translationTarget } from "../translation/config";
import { TranslationStream, type TranslationView } from "../translation/stream";

export const TranslationVisible = createContext(true);

export const ThinkingContent = memo(function ThinkingContent({
  block, caret, variant = "main", allowTranslation = true,
}: {
  block: Extract<Block, { kind: "thinking" }>;
  caret: boolean;
  variant?: "main" | "embedded" | "side";
  allowTranslation?: boolean;
}) {
  const visible = useContext(TranslationVisible);
  const settings = useApp(state => state.settings.translation);
  const profile = useApp(state => settings.provider === "custom"
    ? state.provider?.profiles.find(p => p.id === settings.profileId) : undefined);
  const hidden = useApp(state => state.tasksOpen || state.settingsOpen || state.switchingGuard);
  const active = visible && allowTranslation && !hidden && !!block.text;
  const target = useMemo(() => active ? translationTarget(settings, profile) : null, [active, settings, profile]);
  const [original, setOriginal] = useState(false);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<TranslationView>();
  const stream = useRef<TranslationStream | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    setView(undefined);
    if (!target) return;
    const current = new TranslationStream(target, setView);
    stream.current = current;
    return () => {
      current.cancel();
      stream.current = null;
    };
  }, [target, retry]);

  useEffect(() => {
    const current = stream.current;
    // Skip effects cleaned up before this commit settles (including StrictMode remounts).
    if (current) queueMicrotask(() => {
      if (stream.current === current) current.update(block.text, block.done);
    });
  }, [target, retry, block.text, block.done]);

  const result = target && view && block.text.startsWith(view.source) ? view : undefined;
  const translated = result && result.source !== result.text;
  const text = translated && !original ? result.text + block.text.slice(result.source.length) : block.text;
  useEffect(() => {
    if (variant === "embedded" || block.done || !pinned.current) return;
    const el = body.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, block.done, variant]);

  const action = "select-none rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink";
  const style = variant === "side"
    ? `mt-1.5 ml-1 border-l border-line/70 pl-3 text-[12.5px] leading-[1.6] ${block.done ? "" : "max-h-[180px] overflow-y-auto pr-1"}`
    : `text-ui leading-[1.65] ${variant === "embedded" ? "" : "mt-1.5 ml-1 max-h-[min(320px,40vh)] overflow-y-auto border-l border-line/70 pl-3 pr-1"}`;
  return (
    <>
      {(translated || result?.error) && (
        <div className="flex w-full justify-end">
          {result.error
            ? <button type="button" className={action} title={result.error} onClick={() => setRetry(n => n + 1)}>重新翻译</button>
            : <button type="button" className={action} onClick={() => setOriginal(value => !value)}>
                {original ? "查看译文" : "查看原文"}
              </button>}
        </div>
      )}
      <div ref={body}
        onScroll={event => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className={`w-full min-w-0 select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-muted ${style} ${caret && !block.done ? "streaming-caret" : ""}`}
      >
        {text || "（无可见思考内容）"}
      </div>
    </>
  );
});
