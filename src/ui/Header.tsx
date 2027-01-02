import { useRef, useState } from "react";
import type { TabState } from "../app-store";
import { useApp } from "../app-store";
import { harnessLabel, isAcp } from "../harness";
import { resolveSessionKey } from "../review/store";
import { GuardPill, LeaseLine, useLeaseRemaining } from "./GuardPill";
import { useGitChangedCount } from "../git/changed-count";
import { IconArrowLeftRight, IconChevronRight, IconCloud, IconCloudUpload, IconGitBranch, IconGitGraph, IconPanelRight, IconX } from "./Icons";
import { isImeComposing } from "./ime";
import { shortcutLabel } from "./shortcuts";
import { msg } from "../locale";

function EditableSessionTitle({ tabId, title }: { tabId: string; title: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const settled = useRef(false);

  const finish = (save: boolean) => {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    const next = draft.trim();
    if (!save || !next || next === title) return;
    const state = useApp.getState();
    const tab = state.tabs[tabId];
    if (tab) state.renameSession(tab.chat.sessionId ?? tab.id, next);
  };

  if (editing) {
    return (
      <input
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        autoFocus
        value={draft}
        aria-label={msg("重命名会话")}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(event) => {
          if (isImeComposing(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        }}
        className="surface-label h-7 min-w-0 max-w-[360px] flex-1 rounded-md border border-line-strong bg-canvas px-2 text-ink-strong outline-none"
      />
    );
  }

  return (
    <button
      type="button"
      title={msg("点击重命名")}
      aria-label={msg("重命名会话：{title}", { title })}
      onClick={() => {
        settled.current = false;
        setDraft(title);
        setEditing(true);
      }}
      className="surface-label -mx-1.5 min-w-0 truncate rounded-md px-1.5 py-0.5 text-left font-medium text-ink-strong transition-colors hover:bg-hover"
    >
      {title}
    </button>
  );
}

export function Header({ tab }: { tab: TabState }) {
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const guard = useApp((state) => state.guard);
  const guardEnabled = useApp((state) => state.guardEnabled === true);
  const sessionAliases = useApp((state) => state.workspace.sessionAliases);
  const worktreeSpaces = useApp((state) => state.workspace.worktreeSpaces);
  const sideChat = useApp((state) => state.sideChats[tab.id]);
  const rightPanel = useApp((state) => state.rightPanels[tab.id]);
  const { toggleRightPanel, openReviewInWorkbench, ignoreTaskError, showCloud } = useApp.getState();

  const leaseRemaining = useLeaseRemaining(guard, guardEnabled && !isAcp(tab.harness));
  const firstPrompt = tab.chat.items.find((item) => item.kind === "user");
  const sessionKey = resolveSessionKey(tab);
  const alias = sessionAliases[sessionKey];
  const rawTitle =
    alias ??
    tab.title ??
    (firstPrompt?.kind === "user" && firstPrompt.text ? firstPrompt.text.slice(0, 40) : "");
  const title =
    alias !== undefined ? alias : !rawTitle || rawTitle === "新会话" ? msg("新会话") : rawTitle;

  const isRunning = tab.chat.status === "running" || tab.chat.status === "starting";
  const hasPending = tab.chat.pending.length > 0;
  const rightPanelOpen = rightPanel?.open === true;
  const activeRightTab =
    rightPanel?.tabs.find((item) => item.id === rightPanel.activeId) ?? rightPanel?.tabs[0];
  const gitActive = rightPanelOpen && activeRightTab?.kind === "review";
  const sideChatPending =
    sideChat?.threads.some((thread) => thread.chat.pending.length > 0) ?? false;
  const sideChatRunning =
    sideChat?.threads.some(
      (thread) => thread.chat.status === "running" || thread.chat.status === "starting",
    ) ?? false;
  const changedCount = useGitChangedCount(tab.cwd, tab.chat.status);
  const space = worktreeSpaces.find((s) => s.path === tab.cwd);
  const projectLabel = space
    ? (space.parentCwd.split("/").filter(Boolean).pop() ?? space.parentCwd)
    : tab.projectName === "未选择文件夹" ? msg("未选择文件夹") : tab.projectName;

  return (
    <header
      data-tauri-drag-region
      className="session-header @container relative flex h-12 shrink-0 items-center gap-3 border-b border-line px-4"
    >

      <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2">
        <span className="surface-meta min-w-0 max-w-[140px] shrink truncate text-muted" title={projectLabel}>{projectLabel}</span>
        <IconChevronRight size={12} className="shrink-0 text-subtle" />
        <EditableSessionTitle key={tab.id} tabId={tab.id} title={title} />

        {space && (
          <span
            title={msg("分支 {branch} · {path}", { branch: space.branch, path: space.path })}
            className="inline-flex min-w-0 max-w-[120px] items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 font-mono text-code-sm font-medium text-ok"
          >
            <IconGitBranch size={11} className="shrink-0" />
            <span className="truncate">{space.name}</span>
          </span>
        )}

        {tab.remote && (
          <button
            type="button"
            onClick={() =>
              showCloud({
                section: "workspaces",
                hostId: tab.remote!.hostId,
                workspaceCopyId: tab.remote!.workspaceCopyId,
              })
            }
            title={msg("远端编辑位置：{host} · {path}（保存只改服务器）", {
              host: tab.remote.hostLabel,
              path: tab.remote.remotePath,
            })}
            className="inline-flex min-w-0 max-w-[180px] items-center gap-1 rounded-full bg-blue-soft px-2 py-0.5 font-mono text-code-sm font-medium text-blue transition-opacity hover:opacity-85"
          >
            <IconCloud size={11} className="shrink-0" />
            <span className="truncate">{tab.remote.hostLabel}</span>
          </button>
        )}

        {hasPending ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-warn-soft px-2 py-0.5 text-ui-xs font-medium text-warn">
            <span className="h-1.5 w-1.5 rounded-full bg-warn" />
            <span>{msg("待确认")}</span>
          </span>
        ) : isRunning && tab.chat.retry ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-warn-soft px-2 py-0.5 text-ui-xs font-medium text-warn">
            <span className="pulse-dot bg-warn" />
            {msg("正在重试请求")}
          </span>
        ) : isRunning ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-blue-soft px-2 py-0.5 text-ui-xs font-medium text-blue">
            <span className="pulse-dot bg-blue" />
            <span>{msg("运行中")}</span>
          </span>
        ) : tab.lastError ? (
          <button
            type="button"
            onClick={() => ignoreTaskError(tab.id)}
            title={[tab.task?.error, msg("点击清除失败标记")].filter(Boolean).join("\n")}
            aria-label={msg("清除失败标记")}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-danger-soft px-2 py-0.5 text-ui-xs font-medium text-danger transition-opacity hover:opacity-80"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-danger" />
            <span>{msg("出错")}</span>
            <IconX size={11} />
          </button>
        ) : tab.live ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 px-1 text-ui-xs text-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-ok" />
            <span>{msg("已连接")}</span>
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 max-w-[60%] shrink-0 items-center gap-2">
        {isAcp(tab.harness) ? (
          <span
            title={`${harnessLabel(tab.harness)} ${tab.chat.acp?.agentVersion ?? ""}`.trim()}
            className="min-w-0 truncate rounded-full px-2 py-0.5 text-ui-xs text-muted"
          >
            {harnessLabel(tab.harness)}
            <span className="@max-[520px]:hidden"> {tab.chat.acp?.agentVersion ?? ""}</span>
          </span>
        ) : guardEnabled ? <GuardPill guard={guard} leaseRemaining={leaseRemaining} /> : null}
        {tab.remote ? (
          <button
            type="button"
            aria-label={msg("对比两端")}
            title={msg("对比两端 · 发送或带回")}
            onClick={() =>
              showCloud({
                section: "workspaces",
                hostId: tab.remote!.hostId,
                workspaceCopyId: tab.remote!.workspaceCopyId,
                action: "compare",
              })
            }
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconArrowLeftRight size={15} />
          </button>
        ) : tab.cwd ? (
          <button
            type="button"
            aria-label={msg("在云端继续")}
            title={msg("在云端继续")}
            onClick={() =>
              showCloud({
                section: "workspaces",
                action: "continueInCloud",
                localProjectCwd: tab.cwd,
              })
            }
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconCloudUpload size={15} />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={msg("打开 Git")}
          title={msg("打开 Git · 全部改动")}
          aria-pressed={gitActive}
          onClick={() =>
            openReviewInWorkbench({ tabId: tab.id, source: "header", scopeHint: "all" })
          }
          className={`relative flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md transition-colors hover:bg-hover hover:text-ink ${
            changedCount > 0 ? "px-2" : "w-7"
          } ${gitActive ? "bg-active text-ink" : "text-muted"}`}
        >
          <IconGitGraph size={16} />
          {changedCount > 0 && (
            <span className="rounded-full bg-hover px-1.5 py-px font-mono text-[10px] leading-[13px] tabular-nums text-ink">
              {changedCount}
            </span>
          )}
        </button>
        {!rightPanelOpen && (
          <button
            type="button"
            onClick={() => toggleRightPanel(tab.id)}
            title={msg("打开右侧工作台 ({shortcut})", { shortcut: shortcutLabel("workbench", shortcuts) })}
            aria-label={msg("右侧工作台")}
            aria-pressed={false}
            className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconPanelRight size={15} />
            {sideChatPending ? (
              <span
                aria-label={msg("侧边聊天待确认")}
                className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-warn"
              />
            ) : sideChatRunning ? (
              <span
                aria-label={msg("侧边聊天运行中")}
                className="pulse-dot absolute right-0.5 top-0.5 bg-blue"
              />
            ) : null}
          </button>
        )}
      </div>

      {guardEnabled && !isAcp(tab.harness) && <LeaseLine guard={guard} leaseRemaining={leaseRemaining} />}
    </header>
  );
}
