import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { HARNESSES, hasCapability, harnessLabel, type HarnessId } from "../harness";
import { IconChevronDown, IconFolderPlus, IconPlus, IconPencil, IconRouter, IconSend, IconStop, IconTarget, IconX } from "../ui/Icons";
import { SettingSelect } from "../ui/SettingSelect";
import { useImeGuard } from "../ui/ime";
import { modelsFor, openReference } from "./catalog";
import { newRouterConversation, previewTitles, respondRouter, sendRouter, setRouterEffort, setRouterModel, stopRouter } from "./controller";
import { effortOptionsFor, resolveRouterEffort } from "./effort";
import { configure, loadOlder, pagedEntries, useRouter, type Exchange } from "./ledger";
import { action, AgentIcon, ConversationRow, primary, Report, ReportHeader, useReferenceTitle } from "./Results";
import { TitlePreview } from "./TitlePreview";
import { shouldLoadOlderOnScroll, showNewer, showOlder, tailWindow, visibleRange, type Window } from "./window";

function ModelPicker() {
  const { harness, models, efforts } = useRouter((s) => s.prefs);
  const busy = useRouter((s) => !!s.busy);
  useApp((s) => s.harnessCatalog[harness]);
  useApp((s) => s.lastInit);
  useApp((s) => s.initModelCache);
  useApp((s) => s.provider);
  useEffect(() => {
    void useApp.getState().refreshHarnessModels(harness);
  }, [harness]);
  const app = useApp.getState();
  const model = models[harness] || "";
  const choices = modelsFor(app, harness).filter((m) => m.value && m.value !== "default");
  const effortChoices = effortOptionsFor(app, harness, model);
  const effort = resolveRouterEffort(app, harness, model, efforts[harness]);
  return (
    <>
      <SettingSelect
        value={harness}
        filterLabel="Router Agent"
        up
        disabled={busy}
        options={HARNESSES.filter(h => hasCapability(h.id, "router")).map((h) => ({ value: h.id, label: h.label, icon: <AgentIcon id={h.id} /> }))}
        onChange={(v) => setRouterModel(v as HarnessId)}
      />
      <SettingSelect
        value={model}
        filterLabel="Router 模型"
        up
        disabled={busy}
        menuWidth="w-max min-w-[max(100%,264px)] max-w-[min(380px,calc(100vw-32px))]"
        options={[{ value: "", label: "默认模型" }, ...choices]}
        onChange={(v) => setRouterModel(harness, v)}
      />
      {effortChoices.length > 0 && (
        <SettingSelect
          value={effort}
          filterLabel="Router 推理强度"
          up
          disabled={busy}
          options={[{ value: "", label: "默认强度" }, ...effortChoices]}
          onChange={(v) => setRouterEffort(harness, v)}
        />
      )}
    </>
  );
}

function Permission() {
  const pending = useRouter((s) => s.chat?.pending[0]);
  if (!pending) return null;
  const respond = (allow: boolean, id?: string) => void respondRouter(pending.requestId, allow, id);
  return (
    <div className="rounded-xl border border-line p-3 text-[13px]">
      <p className="text-xs text-muted">
        Router 请求使用 <span className="text-ink">{pending.toolName}</span>
      </p>
      <pre className="mt-2 max-h-28 select-text overflow-auto whitespace-pre-wrap break-all font-mono text-code text-muted">
        {pending.description || JSON.stringify(pending.input)}
      </pre>
      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        <button type="button" className={action + " px-3 py-1.5"} onClick={() => respond(false)}>
          拒绝
        </button>
        {pending.question?.source !== "codex" &&
          (pending.acpOptions ? (
            pending.acpOptions
              .filter((o) => o.kind === "allow_once")
              .map((o) => (
                <button type="button" key={o.optionId} className={primary} onClick={() => respond(true, o.optionId)}>
                  {o.name}
                </button>
              ))
          ) : (
            <button type="button" className={primary} onClick={() => respond(true)}>
              允许一次
            </button>
          ))}
      </div>
    </div>
  );
}

function Transcript({ selected }: { selected?: Exchange }) {
  const pending = useRouter(s => s.chat?.pending[0]?.requestId);
  const report = useRouter(s => s.report);
  const busy = useRouter(s => s.busy);
  const activity = useRouter(s => s.activity);
  const hasMore = useRouter(s => s.hasMore);
  const topicSince = useRouter(s => s.topicSince);
  const all = useRouter((s) => s.entries);
  const pageStart = useRouter((s) => s.pageStart);
  const entries = useMemo(() => pagedEntries({ entries: all, pageStart }), [all, pageStart]);
  const ref = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const readingStart = useRef(true);
  const prevScrollTop = useRef(0);
  const anchor = useRef<{ id: string; offset: number } | undefined>(undefined);
  const paging = useRef(false);
  const [winState, setWinState] = useState<{ topic: number | undefined; win: Window }>({
    topic: topicSince,
    win: tailWindow,
  });
  const win = winState.topic === topicSince ? winState.win : tailWindow;
  const setWin = (next: Window | ((prev: Window) => Window)) =>
    setWinState((curr) => {
      const base = curr.topic === topicSince ? curr.win : tailWindow;
      return { topic: topicSince, win: typeof next === "function" ? next(base) : next };
    });
  const [scrollable, setScrollable] = useState(true);
  const ids = useMemo(() => entries.map((e) => e.id), [entries]);
  const floorOf = (rows: Exchange[]) => {
    if (topicSince === undefined) return 0;
    const i = rows.findIndex((e) => e.at >= topicSince);
    return i < 0 ? rows.length : i;
  };
  const { from, to } = visibleRange(ids, win, floorOf(entries));
  const rows = entries.slice(from, to);
  const tail = entries.at(-1)?.id;
  const remember = () => {
    const el = ref.current;
    if (!el) return;
    for (const node of el.querySelectorAll<HTMLElement>("[data-row]")) {
      if (node.offsetTop + node.offsetHeight > el.scrollTop) {
        anchor.current = { id: node.dataset.row!, offset: node.offsetTop - el.scrollTop };
        return;
      }
    }
  };
  useLayoutEffect(() => {
    const el = ref.current;
    const kept = anchor.current;
    anchor.current = undefined;
    if (!el || !kept) return;
    const node = [...el.querySelectorAll<HTMLElement>("[data-row]")].find((n) => n.dataset.row === kept.id);
    if (node) {
      el.scrollTop = node.offsetTop - kept.offset;
      prevScrollTop.current = el.scrollTop;
    }
  }, [win]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = selected ? 0 : el.scrollHeight;
    prevScrollTop.current = el.scrollTop;
    follow.current = true;
    readingStart.current = true;
    setWin(tailWindow);
  }, [report, tail, topicSince]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && follow.current && !selected && !pending) {
      // Keep the conclusion visible even if a long answer arrives in one event.
      const answer = el.querySelector<HTMLElement>("[data-latest] [data-answer]");
      const start = readingStart.current && answer ? answer.offsetTop - 12 : el.scrollHeight;
      el.scrollTop = Math.min(start, el.scrollHeight);
      prevScrollTop.current = el.scrollTop;
    }
    if (el && !selected && pending) el.scrollTop = el.scrollHeight;
    if (el) setScrollable(el.scrollHeight > el.clientHeight + 1);
  }, [entries, activity, selected, win, topicSince, pending]);
  const older = async () => {
    if (paging.current || selected) return;
    paging.current = true;
    follow.current = false;
    try {
      if (visibleRange(ids, win, floorOf(entries)).from === 0) {
        if (!(await loadOlder())) return;
      }
      const latest = pagedEntries(useRouter.getState());
      remember();
      setWin((w) => showOlder(latest.map((e) => e.id), w, floorOf(latest)));
    } finally {
      paging.current = false;
    }
  };
  const newer = () => {
    if (selected || to >= ids.length) return;
    follow.current = false;
    remember();
    setWin((w) => showNewer(ids, w, floorOf(entries)));
  };
  const hasEarlier = from > 0 || hasMore;
  return (
    <div
      ref={ref}
      role="region"
      aria-label={selected ? "任务汇报" : "Router 对话"}
      onWheel={(e) => {
        const el = e.currentTarget;
        if (e.deltaY < 0 && (el.scrollHeight <= el.clientHeight + 1 || el.scrollTop <= 1) && hasEarlier) void older();
      }}
      onScroll={(e) => {
        const el = e.currentTarget;
        const prev = prevScrollTop.current;
        if (Math.abs(prev - el.scrollTop) > 1) readingStart.current = false;
        prevScrollTop.current = el.scrollTop;
        const canScroll = el.scrollHeight > el.clientHeight + 1;
        follow.current = !canScroll || el.scrollTop + el.clientHeight >= el.scrollHeight - 45;
        if (selected) return;
        if (
          shouldLoadOlderOnScroll({
            scrollTop: el.scrollTop,
            prevScrollTop: prev,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            hasEarlier,
          })
        ) {
          void older();
        } else if (canScroll && follow.current && to < ids.length) {
          newer();
        }
      }}
      className="router-transcript relative min-h-0 flex-1 space-y-7 overflow-y-auto overscroll-contain px-5 py-5 text-prose [&>[data-row]]:mx-auto [&>[data-row]]:max-w-[780px]"
    >
      {selected ? (
        <Report row={selected} />
      ) : (
        <>
          {hasEarlier && !scrollable && (
            <button type="button" className={action + " mx-auto flex"} onClick={() => void older()}>
              显示更早的对话
            </button>
          )}
          {rows.map((row) => (
            <div key={row.id} data-row={row.id} data-latest={row.id === tail ? "" : undefined}>
              <ConversationRow row={row} />
            </div>
          ))}
          {!rows.length && !busy && (
            <div className="flex h-full flex-col items-center justify-center gap-2 py-4 text-center">
              <IconRouter size={28} className="mb-1 text-muted" />
              <p className="font-medium text-ink">想跟进哪个任务？</p>
              <p className="text-ui text-muted">告诉我项目名或会话主题，我可以查进展、找会话或安排新任务。</p>
            </div>
          )}
          {busy && (
            <div role="status" className="mx-auto max-w-[820px] space-y-2.5">
              <div className="flex items-center gap-2 text-[13px]">
                <IconRouter size={17} />
                <span className="status-shimmer font-medium">{activity || "正在回复"}</span>
              </div>
              <Permission />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function RouterPanel() {
  const { expanded, prefs, draft, busy, loaded, issue, entries, report, titlePreview } = useRouter();
  const { onCompositionStart, onCompositionEnd, isImeEvent } = useImeGuard();
  const input = useRef<HTMLTextAreaElement>(null);
  const ready = !!prefs.path;
  const bound = prefs.bound;
  const boundTitle = useReferenceTitle(bound);
  const selected = entries.find((e) => e.id === report);
  const toggle = () => {
    useRouter.setState({ expanded: !expanded, report: undefined });
    input.current?.focus();
  };
  const setup = () => useRouter.setState({ setup: true });
  const send = () => {
    if (!ready) return setup();
    if (draft.trim() && !busy) void sendRouter(draft);
  };
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = Math.min(112, el.scrollHeight) + "px";
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [draft, expanded, titlePreview]);
  const submit = !ready ? (
    <button type="button" disabled={!loaded} onClick={setup} className={primary + " h-8"}>
      <IconFolderPlus size={14} />
      设置工作区
    </button>
  ) : busy ? (
    <button
      type="button"
      onClick={stopRouter}
      aria-label="停止 Router"
      title="停止"
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-active/80 text-ink transition-[background-color,transform] hover:bg-active active:scale-[0.94]"
    >
      <IconStop size={14} />
    </button>
  ) : (
    <button
      type="button"
      disabled={!loaded || !draft.trim()}
      onClick={send}
      aria-label="发送给 Router"
      title="发送 (Enter)"
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink transition-[opacity,transform] hover:opacity-90 active:scale-[0.94] disabled:active:scale-100"
    >
      <IconSend size={15} />
    </button>
  );
  return (
    <section aria-label="Router 主会话" data-expanded={expanded} className="router-panel flex min-h-0 min-w-0 flex-col">
      {titlePreview ? <TitlePreview /> : (
        <>
        {expanded && (
          <>
            <header className="flex h-12 shrink-0 items-center gap-1 border-b border-line px-3">
              {selected ? (
                <ReportHeader row={selected} />
              ) : (
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 py-1 surface-label text-ink transition-colors hover:bg-hover disabled:opacity-50"
                  aria-label="收起 Router"
                  aria-expanded="true"
                  title="收起 (Esc)"
                  onClick={toggle}
                >
                  <IconRouter size={17} />
                  <span className="mx-1 font-semibold">Router</span>
                  <IconChevronDown size={13} className="text-muted" />
                </button>
              )}
              {!selected && (
                <div className="ml-auto flex items-center gap-1">
                  {ready && (
                    <button
                      type="button"
                      className={action}
                      aria-label="整理最近会话标题"
                      title="使用当前 Router 模型预览最近 8 个会话的短标题"
                      disabled={!!busy || !loaded}
                      onClick={() => void previewTitles()}
                    >
                      <IconPencil size={14} />
                      整理标题
                    </button>
                  )}
                <button
                  type="button"
                  className="inline-flex size-7 disabled:opacity-40 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
                  aria-label="新对话"
                  title="新对话"
                  disabled={!!busy}
                  onClick={() => { newRouterConversation(); input.current?.focus(); }}
                >
                  <IconPlus size={16} />
                </button>
                </div>
              )}
            </header>
            <Transcript selected={selected} />
          </>
        )}
        {issue && (
          <p role="alert" className="px-4 py-1 text-xs text-danger">
            {issue}
          </p>
        )}
        <div className="router-composer composer-card shrink-0 px-3 py-2">
          {bound && (
            <div className="mb-1 flex">
              <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-hover py-0.5 pl-2 pr-0.5 text-xs">
                <IconTarget size={13} active className="text-blue" />
                <span className="shrink-0 text-muted">关联会话</span>
                <button
                  type="button"
                  className="min-w-0 truncate hover:underline"
                  title={harnessLabel(bound.harness) + " · " + bound.cwd}
                  onClick={() => void openReference(bound)}
                >
                  {boundTitle}
                </button>
                <button
                  type="button"
                  className="rounded-full p-1 text-muted transition-colors hover:bg-hover hover:text-ink"
                  disabled={!!busy}
                  onClick={() => configure({ bound: undefined })}
                  aria-label="取消发送目标"
                  title="取消发送目标"
                >
                  <IconX size={11} />
                </button>
              </span>
            </div>
          )}
          <div className="flex items-end gap-2">
            {!expanded && (
              <button
                type="button"
                className="inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-2 py-1 surface-label text-ink transition-colors hover:bg-hover disabled:opacity-50 h-8"
                aria-label="展开 Router"
                aria-expanded="false"
                title="展开 Router 对话"
                onClick={toggle}
              >
                <IconRouter size={17} />
                <span className="mx-1 font-semibold">Router</span>
                <IconChevronDown size={12} className="rotate-180 text-muted" />
                {(busy || entries.at(-1)?.proposal) && (
                  <span className={"size-1.5 rounded-full bg-blue" + (busy ? " pulse-dot" : "")} />
                )}
              </button>
            )}
            <textarea
              ref={input}
              id="router-message"
              rows={1}
              value={draft}
              aria-label="给 Router 发消息"
              className="surface-label min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 outline-none placeholder:text-subtle"
              placeholder={
                busy ? "可以先写下一条消息…" : bound ? "询问此会话的进度，或交代下一步…" : expanded ? "询问进度，或安排新任务…" : "查找会话、询问进度，或安排新任务…"
              }
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onChange={(e) => useRouter.setState({ draft: e.target.value })}
              onKeyDown={(e) => {
                if (isImeEvent(e)) return;
                if (e.key === "Escape" && expanded) {
                  e.preventDefault();
                  toggle();
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            {!expanded && submit}
          </div>
          {expanded && (
            <div className="mt-1 flex items-center gap-1">
              <ModelPicker />
              <span className="flex-1" />
              {submit}
            </div>
          )}
        </div>
        </>
      )}
    </section>
  );
}
