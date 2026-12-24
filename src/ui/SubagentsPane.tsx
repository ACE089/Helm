import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useApp, type TabState } from "../app-store";
import { bridge } from "../bridge";
import type { LoadedSubagentSession } from "../bridge/types";
import { replayAcpUpdates } from "../chat/acp-reducer";
import { createChatState, reduceChat } from "../chat/reducer";
import {
  computeSubagentDurationMs,
  findSubagentBySessionId,
  formatSubagentDuration,
  formatSubagentModelEffort,
  normalizeSubagentStatus,
  subagentStatusLabel,
  type SubagentRecord,
} from "../chat/subagents";
import { groupChatItems, type AssistantTurnGroup } from "../chat/turn-groups";
import type { Block } from "../chat/types";
import { relativeTime } from "../format";
import { nativeSessionId } from "../harness";
import { msg, useUiLanguage } from "../locale";
import {
  HarnessIcon,
  IconAlertCircle,
  IconArrowLeft,
  IconRefresh,
  IconSideChat,
  SubagentAvatar,
} from "./Icons";
import { Markdown, MarkdownNavigationProvider } from "./Markdown";
import { CopyButton, ProcessTimeline } from "./MessageList";
import { TurnPlanCard } from "./TurnPlanCard";
import { ExternalSubagentDetail, ExternalSubagentRow } from "./ExternalSubagent";
import { useNow } from "./use-now";

const LIVE_POLL_INTERVAL_MS = 1800;

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : msg("无法加载子智能体会话");
}

function sortSubagents(records: readonly SubagentRecord[]): SubagentRecord[] {
  return [...records].sort((a, b) => {
    const aTime = a.updatedAtMs ?? a.createdAtMs ?? 0;
    const bTime = b.updatedAtMs ?? b.createdAtMs ?? 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.name.localeCompare(b.name);
  });
}

const SubagentTurnView = memo(function SubagentTurnView({
  group,
  tabId,
  subagents,
  onSelectSubagent,
}: {
  group: AssistantTurnGroup;
  tabId: string;
  subagents?: Record<string, SubagentRecord>;
  onSelectSubagent: (id: string | null) => void;
}) {
  const copyText = useMemo(() => {
    if (group.finalTextBlocks.length > 0) {
      return group.finalTextBlocks.map((step) => step.block.text).join("\n\n");
    }
    return group.assistants
      .flatMap((assistant) =>
        assistant.blocks.filter((b): b is Extract<Block, { kind: "text" }> => b.kind === "text"),
      )
      .map((b) => b.text)
      .join("\n\n");
  }, [group.finalTextBlocks, group.assistants]);

  return (
    <div className="group flex min-w-0 flex-col gap-1.5">
      <TurnPlanCard plan={group.plan} live={group.isLive} />
      {group.processSteps.length > 0 && (
        <ProcessTimeline
          steps={group.processSteps}
          tabId={tabId}
          live={group.isLive}
          subagents={subagents}
          onInspectSubagent={(id) => onSelectSubagent(id)}
        />
      )}

      {group.finalTextBlocks.length > 0 && (
        <div className="flex min-w-0 flex-col gap-3">
          {group.finalTextBlocks.map((step, idx) => (
            <div
              key={`${step.itemId}-final-${idx}`}
              className={`min-w-0 ${step.isStreamLive ? "streaming-caret" : ""}`}
            >
              <Markdown text={step.block.text} />
            </div>
          ))}
        </div>
      )}

      {group.isLive && !group.plan && group.processSteps.length === 0 && group.finalTextBlocks.length === 0 && (
        <div className="status-shimmer text-ui-sm text-muted">{msg("正在思考…")}</div>
      )}

      {group.turnEnd?.isError && !group.isInterrupted && (
        <div className="font-mono text-ui-xs text-danger">
          {group.turnEnd.text || msg("执行出错")}
        </div>
      )}

      {copyText && !group.isLive && (
        <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <CopyButton text={copyText} title={msg("复制回复")} />
        </div>
      )}
    </div>
  );
});

function SubagentDetailView({
  tab,
  selectedSubagentId,
  onSelectSubagent,
  swarmTask,
  swarmActions,
}: {
  tab: TabState;
  selectedSubagentId: string;
  onSelectSubagent: (id: string | null) => void;
  swarmTask?: string;
  swarmActions?: ReactNode;
}) {
  const lang = useUiLanguage();
  const record =
    tab.chat.subagents?.[selectedSubagentId] ??
    findSubagentBySessionId(tab.chat.subagents, selectedSubagentId);
  const [loaded, setLoaded] = useState<LoadedSubagentSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const pendingFinalRefreshRef = useRef(false);
  const seqRef = useRef(0);
  const revisionRef = useRef<string | null>(null);
  const recordStatusRef = useRef(record?.status);
  recordStatusRef.current = record?.status;

  const parentSessionId = tab.chat.sessionId
    ? nativeSessionId(tab.harness, tab.chat.sessionId)
    : "";
  const childSessionId = record?.source ? "" : record?.sessionId
    ? nativeSessionId(tab.harness, record.sessionId)
    : tab.harness === "codex"
      ? selectedSubagentId
      : "";
  const canFetchRemote = Boolean(
    childSessionId &&
      bridge?.loadSubagentSession &&
      (record?.inspectable !== false || tab.harness === "antigravity"),
  );

  const fetchDetail = useCallback(
    async (silent = false) => {
      if (!canFetchRemote || !bridge?.loadSubagentSession || inFlightRef.current) return;
      if (silent && document.visibilityState === "hidden") return;
      inFlightRef.current = true;
      const seq = ++seqRef.current;
      if (!silent) {
        revisionRef.current = null;
        setLoading(true);
        setError(null);
      }
      try {
        const res = await bridge.loadSubagentSession(
          tab.harness,
          parentSessionId,
          childSessionId,
          tab.cwd,
          tab.id,
          silent ? revisionRef.current : null,
        );
        if (seq !== seqRef.current) return;
        if (res.revision !== undefined) {
          revisionRef.current = res.revision ?? null;
        }
        if (silent && res.unchanged) {
          return;
        }
        setLoaded(res);
        setError(null);
        const remoteStatus = res.status ? normalizeSubagentStatus(res.status, "completed") : null;
        if (remoteStatus && recordStatusRef.current && remoteStatus !== recordStatusRef.current) {
          void useApp.getState().syncTabSubagents(tab.id);
        }
      } catch (err) {
        if (seq !== seqRef.current) return;
        if (!silent) {
          setError(errorMessage(err));
        }
      } finally {
        if (seq === seqRef.current) {
          setLoading(false);
          inFlightRef.current = false;
          if (pendingFinalRefreshRef.current) {
            pendingFinalRefreshRef.current = false;
            if (document.visibilityState !== "hidden") {
              void fetchDetail(true);
            }
          }
        }
      }
    },
    [canFetchRemote, childSessionId, parentSessionId, tab.cwd, tab.harness, tab.id],
  );

  const source = JSON.stringify([tab.id, tab.cwd, tab.harness, parentSessionId, childSessionId, selectedSubagentId, canFetchRemote]);
  const lastSource = useRef(source);
  useEffect(() => {
    if (source !== lastSource.current) {
      lastSource.current = source;
      revisionRef.current = null;
      setLoaded(null);
      setError(null);
      setLoading(false);
    }
    if (canFetchRemote) void fetchDetail(false);
    return () => {
      inFlightRef.current = false;
      pendingFinalRefreshRef.current = false;
      seqRef.current += 1;
    };
  }, [source, canFetchRemote, fetchDetail]);

  const effectiveStatus =
    record?.status ?? (loaded?.status ? normalizeSubagentStatus(loaded.status, "completed") : "completed");
  const isRunning = effectiveStatus === "running";
  const isActive = isRunning || effectiveStatus === "waiting";
  const now = useNow(isRunning && !record?.source ? 1000 : null);

  const prevActiveRef = useRef(isActive);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (!wasActive || isActive || !canFetchRemote || tab.harness === "claude") return;
    if (document.visibilityState === "hidden") {
      const onVisible = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", onVisible);
        if (inFlightRef.current) {
          pendingFinalRefreshRef.current = true;
        } else {
          void fetchDetail(true);
        }
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    }
    if (inFlightRef.current) {
      pendingFinalRefreshRef.current = true;
    } else {
      void fetchDetail(true);
    }
  }, [isActive, canFetchRemote, tab.harness, fetchDetail]);

  useEffect(() => {
    if (!isActive || !canFetchRemote || tab.harness === "claude") return;
    const timer = setInterval(() => {
      void fetchDetail(true);
    }, LIVE_POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void fetchDetail(true);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isActive, canFetchRemote, tab.harness, fetchDetail]);

  const replayed = useMemo(() => {
    if (!loaded) return undefined;
    if (loaded.protocol === "claude") {
      if (!loaded.claudeLines?.length) return undefined;
      return reduceChat(
        createChatState({ harness: "claude", cwd: tab.cwd, status: "idle" }),
        {
          kind: "local_history",
          sessionId: loaded.sessionId,
          cwd: tab.cwd,
          truncated: false,
          lines: loaded.claudeLines,
        },
        Date.now(),
      );
    }
    if (!loaded.updates?.length) return undefined;
    const safeUpdates = loaded.updates.filter(
      (u): u is Record<string, unknown> => Boolean(u && typeof u === "object" && !Array.isArray(u)),
    );
    return replayAcpUpdates(tab.harness, safeUpdates, {
      settleRunning: !isActive,
    });
  }, [loaded, tab.cwd, tab.harness, isActive, lang]);

  const { items: effectiveItems, subagents: effectiveSubagents } = useMemo(() => {
    const liveItems = record?.liveItems;
    const preferLive = tab.harness === "claude" && isRunning && liveItems?.length;
    if (replayed?.items.length && !preferLive) return replayed;
    return { items: liveItems ?? [], subagents: undefined };
  }, [tab.harness, isRunning, replayed, record?.liveItems]);

  const displayName =
    (record?.name && record.name !== "子智能体" && record.name !== msg("子智能体") ? record.name : loaded?.name) ||
    record?.name ||
    msg("子智能体");
  const effectiveModel = loaded?.model || record?.model;
  const effectiveEffort = loaded?.effort || record?.effort;
  const modelEffortText = formatSubagentModelEffort(effectiveModel, effectiveEffort);
  const runner = record?.source === "runner";
  const avatarSeed = selectedSubagentId || displayName;

  const durationMs = useMemo(
    () =>
      computeSubagentDurationMs({
        isRunning,
        nowMs: now,
        loadedDurationMs: loaded?.durationMs,
        activeStartedAtMs: loaded?.activeStartedAtMs,
        record,
        items: effectiveItems,
      }),
    [
      isRunning,
      now,
      loaded?.durationMs,
      loaded?.activeStartedAtMs,
      record,
      effectiveItems,
    ],
  );

  const durationText = durationMs !== undefined ? formatSubagentDuration(durationMs) : "";
  const entries = useMemo(
    () => groupChatItems(effectiveItems, isRunning),
    [effectiveItems, isRunning],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
        <button
          type="button"
          onClick={() => onSelectSubagent(null)}
          title={msg("返回子智能体列表")}
          aria-label={msg("返回子智能体列表")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <IconArrowLeft size={15} />
        </button>

        {runner ? null : record?.source ? <HarnessIcon id={record.harness ?? "antigravity"} size={20} className="shrink-0" /> :
          <SubagentAvatar seed={avatarSeed} size={20} active={isRunning} className="shrink-0" />}
        <span
          className="min-w-0 truncate text-ui font-medium text-ink-strong"
          title={[record?.path ?? loaded?.path, record?.role ?? loaded?.role, displayName]
            .filter(Boolean)
            .join(" · ")}
        >
          {displayName}
        </span>

        {runner ? null : isRunning ? (
          <span className="pulse-dot shrink-0 bg-blue" aria-label={msg("运行中")} />
        ) : effectiveStatus !== "completed" ? (
          <span
            className={`shrink-0 text-ui-xs ${
              effectiveStatus === "failed" ? "text-danger" : "text-warn"
            }`}
          >
            {subagentStatusLabel(effectiveStatus)}
          </span>
        ) : null}

        <div className="flex-1" />

        {!runner && modelEffortText && (
          <span className="max-w-[180px] truncate text-ui-xs text-muted">
            {modelEffortText}
          </span>
        )}

        {canFetchRemote && (
          <button
            type="button"
            onClick={() => void fetchDetail(false)}
            disabled={loading}
            title={msg("刷新子智能体会话")}
            aria-label={msg("刷新子智能体会话")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <IconRefresh size={14} className={loading ? "animate-spin" : ""} />
          </button>
        )}
      </div>

      {swarmTask && (
        <div className="shrink-0 border-b border-line px-3 py-2">
          <div className="mb-0.5 text-ui-xs font-medium text-subtle">{msg("任务")}</div>
          <div className="max-h-16 overflow-y-auto break-words text-ui-sm leading-5 text-ink">{swarmTask}</div>
        </div>
      )}
      {swarmActions}

      <MarkdownNavigationProvider value={{ tabId: tab.id, cwd: tab.cwd, sessionId: tab.chat.sessionId }}>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {!record?.source && durationText && (
            <div className="mb-3 text-ui-sm text-muted">{msg("用时 {duration}", { duration: durationText })}</div>
          )}

          {record?.source ? <ExternalSubagentDetail record={record} records={tab.chat.subagents} parent={tab.harness} parentItems={tab.chat.items} /> : entries.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-4">
              {entries.map((entry, idx) => {
                if (entry.kind === "user") {
                  return (
                    <div key={entry.item.id || `u-${idx}`} className="flex min-w-0 flex-col items-end">
                      <div className="min-w-0 max-w-[88%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[12px] bg-user-bubble px-3.5 py-2 text-prose leading-[1.6] text-user-bubble-ink">
                        {entry.item.text}
                      </div>
                    </div>
                  );
                }
                if (entry.kind === "notice") {
                  return (
                    <div
                      key={entry.item.id || `n-${idx}`}
                      className={`text-ui-sm ${
                        entry.item.level === "error"
                          ? "text-danger"
                          : entry.item.level === "warn"
                            ? "text-warn"
                            : "text-muted"
                      }`}
                    >
                      {entry.item.text}
                    </div>
                  );
                }
                return (
                  <SubagentTurnView
                    key={entry.id}
                    group={entry}
                    tabId={tab.id}
                    subagents={effectiveSubagents}
                    onSelectSubagent={onSelectSubagent}
                  />
                );
              })}
            </div>
          ) : loading ? (
            <div className="flex items-center gap-2 py-8 text-ui-sm text-muted">
              <span className="spinner !h-3.5 !w-3.5 !border-blue !border-t-transparent" aria-hidden="true" />
              <span>{msg("正在加载子智能体会话…")}</span>
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-3">
              {error && (
                <div className="flex items-center gap-2 text-ui-sm text-danger">
                  <IconAlertCircle size={14} className="shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{error}</span>
                  {canFetchRemote && (
                    <button
                      type="button"
                      onClick={() => void fetchDetail(false)}
                      className="rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      {msg("重试")}
                    </button>
                  )}
                </div>
              )}

              {record?.prompt && (
                <div className="flex min-w-0 flex-col items-end">
                  <div className="min-w-0 max-w-[88%] select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-[12px] bg-user-bubble px-3.5 py-2 text-prose leading-[1.6] text-user-bubble-ink">
                    {record.prompt}
                  </div>
                </div>
              )}

              {record?.events && record.events.length > 0 && (
                <div className="flex flex-col gap-1 border-l border-line pl-3 text-ui-sm text-muted">
                  {record.events.map((ev) => (
                    <div key={ev.id} className="flex items-center gap-2 py-0.5">
                      {ev.kind === "interacted" ? (
                        <IconSideChat size={13} className="shrink-0" />
                      ) : ev.kind === "failed" || ev.kind === "interrupted" ? (
                        <IconAlertCircle size={13} className="shrink-0" />
                      ) : (
                        <SubagentAvatar seed={avatarSeed} size={14} className="shrink-0" />
                      )}
                      <span>
                        {ev.kind === "started"
                          ? msg("{name} 开始工作", { name: displayName })
                          : ev.kind === "interacted"
                            ? msg("已向 {name} 发送消息", { name: displayName })
                            : ev.kind === "completed"
                              ? msg("{name} 已完成", { name: displayName })
                              : ev.kind === "interrupted"
                                ? msg("{name} 已中断", { name: displayName })
                                : msg("{name} 执行失败", { name: displayName })}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {record?.summary && (
                <div className="min-w-0">
                  <Markdown text={record.summary} />
                </div>
              )}

              {!error && (
                <div className="py-2 text-ui-xs text-subtle">
                  {record?.inspectable === false
                    ? msg("当前运行环境暂未提供该子智能体的独立会话回放")
                    : msg("暂无更多对话记录")}
                </div>
              )}
            </div>
          )}
        </div>
      </MarkdownNavigationProvider>
    </div>
  );
}

export function SubagentsPane({
  tab,
  selectedSubagentId,
  onSelectSubagent,
  swarmTask,
  swarmActions,
}: {
  tab: TabState;
  selectedSubagentId: string | null;
  onSelectSubagent: (id: string | null) => void;
  swarmTask?: string;
  swarmActions?: ReactNode;
}) {
  const now = useNow(15_000);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    void useApp.getState().syncTabSubagents(tab.id);
  }, [tab.id, tab.chat.sessionId, tab.harness, tab.cwd]);

  const { active, finished } = useMemo(() => {
    const sorted = sortSubagents(Object.values(tab.chat.subagents ?? {}));
    return {
      active: sorted.filter((item) => item.status === "running" || item.status === "waiting"),
      finished: sorted.filter((item) => item.status !== "running" && item.status !== "waiting"),
    };
  }, [tab.chat.subagents]);

  if (selectedSubagentId) {
    return (
      <SubagentDetailView
        key={selectedSubagentId}
        tab={tab}
        selectedSubagentId={selectedSubagentId}
        onSelectSubagent={onSelectSubagent}
        swarmTask={swarmTask}
        swarmActions={swarmActions}
      />
    );
  }

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await useApp.getState().syncTabSubagents(tab.id);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="flex items-center justify-between px-1 pb-2">
          <span className="text-ui-xs font-medium text-muted">
            {msg("活跃 · {count}", { count: active.length })}
          </span>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            title={msg("刷新子智能体列表")}
            aria-label={msg("刷新子智能体列表")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <IconRefresh size={13} className={refreshing ? "animate-spin" : ""} />
          </button>
        </div>

        {active.length === 0 ? (
          <div className="px-1 py-2 text-ui text-muted">{msg("没有已开启的子代理")}</div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {active.map((sub) => {
              if (sub.source) return <ExternalSubagentRow key={sub.id} record={sub} inspect={() => onSelectSubagent(sub.id)} />;
              const ts = sub.updatedAtMs ?? sub.createdAtMs;
              const modelText = formatSubagentModelEffort(sub.model, sub.effort);
              const roleSubtitle =
                sub.role && sub.role !== sub.name && sub.role !== "self" ? sub.role : undefined;
              const subtitle = sub.latestActivity || modelText || roleSubtitle;
              const secondaryModel = sub.latestActivity && modelText ? modelText : undefined;
              const rowTitle = [sub.name, modelText, sub.latestActivity, sub.path ?? roleSubtitle]
                .filter(Boolean)
                .join(" · ");
              return (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => onSelectSubagent(sub.id)}
                  title={rowTitle}
                  className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-hover"
                >
                  <SubagentAvatar
                    seed={sub.id || sub.name}
                    size={20}
                    active={sub.status === "running"}
                    className="shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">
                    {sub.name}
                  </span>
                  {secondaryModel && (
                    <span className="max-w-[140px] shrink-0 truncate text-ui-xs text-muted">
                      {secondaryModel}
                    </span>
                  )}
                  {subtitle && (
                    <span className="max-w-[160px] truncate text-ui-xs text-subtle">
                      {subtitle}
                    </span>
                  )}
                  {sub.status === "running" ? (
                    <span className="pulse-dot shrink-0 bg-blue" aria-label={msg("运行中")} />
                  ) : (
                    <span className="shrink-0 text-ui-xs text-warn">{msg("等待消息")}</span>
                  )}
                  {ts !== undefined && (
                    <span className="shrink-0 text-ui-xs text-subtle">
                      {relativeTime(ts, now)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {finished.length > 0 && (
          <div className="mt-5">
            <div className="px-1 pb-2 text-ui-xs font-medium text-muted">
              {msg("已结束 · {count}", { count: finished.length })}
            </div>
            <div className="flex flex-col gap-0.5">
              {finished.map((sub) => {
                if (sub.source) return <ExternalSubagentRow key={sub.id} record={sub} inspect={() => onSelectSubagent(sub.id)} />;
                const ts = sub.updatedAtMs ?? sub.createdAtMs;
                const modelText = formatSubagentModelEffort(sub.model, sub.effort);
                const roleSubtitle =
                  sub.role && sub.role !== sub.name && sub.role !== "self" ? sub.role : undefined;
                const metaText = [modelText, roleSubtitle].filter(Boolean).join(" · ");
                const rowTitle = [sub.name, modelText, sub.path ?? roleSubtitle]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => onSelectSubagent(sub.id)}
                    title={rowTitle}
                    className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-hover"
                  >
                    <SubagentAvatar seed={sub.id || sub.name} size={20} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-ui text-ink">
                      {sub.name}
                    </span>
                    {sub.status === "failed" ? (
                      <span className="shrink-0 text-ui-xs text-danger">{msg("失败")}</span>
                    ) : sub.status === "interrupted" ? (
                      <span className="shrink-0 text-ui-xs text-warn">{msg("已中断")}</span>
                    ) : metaText ? (
                      <span className="max-w-[180px] truncate text-ui-xs text-subtle">
                        {metaText}
                      </span>
                    ) : null}
                    {ts !== undefined && (
                      <span className="shrink-0 text-ui-xs text-subtle">
                        {relativeTime(ts, now)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
