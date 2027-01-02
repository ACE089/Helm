import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import type {
  NodeId,
  PreflightDiagnostic,
  WorkflowNode,
  WorkflowNodeKind,
} from "../../../cloud/types";
import {
  availableNodeKinds,
  NODE_HEIGHT,
  NODE_WIDTH,
  WORKFLOW_NODE_META,
} from "../../../cloud/workflow-graph";
import { harnessLabel, isHarnessId } from "../../../harness";
import { msg } from "../../../locale";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArchive,
  IconBarChart,
  IconClock,
  IconCloudUpload,
  IconFileDiff,
  IconFolder,
  IconGitBranch,
  IconGitCommit,
  IconLayers,
  IconPlus,
  IconRotateCcw,
  IconShieldQuestion,
  IconSparkles,
  IconTerminal,
  IconTrash,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { MenuPresence } from "../../MenuPresence";
import { HoverHighlight } from "../../SelectionMotion";

export function WorkflowNodeIcon({ kind, size = 14 }: { kind: WorkflowNodeKind; size?: number }) {
  const cls = "shrink-0";
  switch (kind) {
    case "trigger":
      return <IconClock size={size} className={cls} />;
    case "workspace":
      return <IconFolder size={size} className={cls} />;
    case "agent":
      return <IconSparkles size={size} className={cls} />;
    case "test":
      return <IconTerminal size={size} className={cls} />;
    case "review":
      return <IconShieldQuestion size={size} className={cls} />;
    case "parallel":
      return <IconGitBranch size={size} className={cls} />;
    case "join":
      return <IconLayers size={size} className={cls} />;
    case "changeCheck":
      return <IconFileDiff size={size} className={cls} />;
    case "commit":
      return <IconGitCommit size={size} className={cls} />;
    case "push":
      return <IconCloudUpload size={size} className={cls} />;
    case "saveSnapshot":
      return <IconArchive size={size} className={cls} />;
    case "report":
      return <IconBarChart size={size} className={cls} />;
  }
}

export function summarizeNodeCard(
  node: WorkflowNode,
  noGitMode = false,
): { badge: string; detail: string; badgeTone?: "ok" | "warn" | "blue" } {
  const cfg = node.config;
  switch (cfg.kind) {
    case "trigger": {
      const t = cfg.trigger;
      const onceText =
        t.mode === "once" && t.atMs && Number.isFinite(t.atMs)
          ? (() => {
              const d = new Date(t.atMs);
              const pad = (n: number) => String(n).padStart(2, "0");
              return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
            })()
          : null;
      const modeLabel =
        t.mode === "manual"
          ? msg("手动")
          : t.mode === "once"
            ? onceText ?? msg("仅一次")
            : t.mode === "daily"
              ? `${msg("每天")} ${t.time ?? "01:00"}`
              : t.mode === "weekly"
                ? `${msg("每周")} ${t.time ?? "01:00"}`
                : t.mode === "monthly"
                  ? msg("每月 {day} 日", { day: t.dayOfMonth ?? 1 })
                  : msg("定时");
      return { badge: modeLabel, detail: t.timezone, badgeTone: "blue" };
    }
    case "workspace": {
      const detail =
        cfg.sourceMode === "uploadedSnapshot"
          ? cfg.snapshotId
            ? msg("快照 {id}", { id: cfg.snapshotId })
            : msg("等待上传本机快照")
          : cfg.sourceMode === "remoteDir"
            ? msg("直接打开远端目录")
            : cfg.baseBranch || "origin/main";
      return {
        badge: cfg.createIsolatedWorktree ? "Worktree" : msg("独立副本"),
        detail,
      };
    }
    case "agent": {
      const agentName = isHarnessId(cfg.agent) ? harnessLabel(cfg.agent) : cfg.agent;
      return {
        badge: agentName,
        detail: cfg.prompt.trim() || msg("点击填写任务提示词"),
        badgeTone: cfg.agent === "antigravity" ? "warn" : "blue",
      };
    }
    case "test":
      return {
        badge: cfg.trusted ? msg("已信任") : msg("待信任"),
        detail: cfg.scriptName || cfg.command || msg("未选择测试脚本"),
        badgeTone: cfg.trusted ? "ok" : "warn",
      };
    case "review":
      return {
        badge: cfg.reviewer === "human" ? msg("人工确认") : msg("智能体审阅"),
        detail: cfg.instructions || msg("审阅变更与返工意见"),
        badgeTone: "warn",
      };
    case "parallel":
      return {
        badge: msg("{count} 路并行", { count: Math.max(2, cfg.branchLabels.length) }),
        detail: cfg.onSiblingFailure === "cancelOthers" ? msg("任一失败取消其他") : msg("等待全部结束"),
        badgeTone: "blue",
      };
    case "join":
      return {
        badge: msg("全部通过"),
        detail:
          cfg.mergeStrategy === "readOnly"
            ? msg("只读检查汇合")
            : cfg.mergeStrategy === "mergeAndRetest"
              ? msg("合并冲突后复测")
              : msg("按独立仓库汇合"),
      };
    case "changeCheck":
      return {
        badge: cfg.scanSecrets ? msg("含密钥扫描") : msg("范围检查"),
        detail: cfg.skipPublishOnNoChanges
          ? noGitMode
            ? msg("无改动时跳过保存快照")
            : msg("无改动时跳过提交与发布")
          : msg("检查越界与敏感文件"),
      };
    case "commit":
      return {
        badge: cfg.generateMessage ? msg("自动生成说明") : msg("逐仓提交"),
        detail: cfg.freezeTestedTree ? msg("冻结已测试内容后提交") : msg("按仓库创建提交"),
      };
    case "push":
      return {
        badge:
          cfg.publishMode === "autoPushNewBranch"
            ? msg("自动推新分支")
            : cfg.publishMode === "commitAwaitReview"
              ? msg("提交后待确认")
              : msg("仅保留改动"),
        detail:
          cfg.publishMode === "autoPushNewBranch"
            ? `${cfg.branchPrefix}{runId}`
            : msg("不自动推送到代码托管端"),
        badgeTone: cfg.publishMode === "autoPushNewBranch" ? "warn" : "ok",
      };
    case "saveSnapshot":
      return {
        badge: msg("无 Git 快照"),
        detail: cfg.labelTemplate || "result-{runId}",
        badgeTone: "ok",
      };
    case "report":
      return {
        badge: msg("结果汇总"),
        detail: msg("保留 Diff、会话与待审批记录"),
      };
  }
}

export interface WorkflowNodeCardProps {
  node: WorkflowNode;
  noGitMode: boolean;
  selected: boolean;
  dimmed: boolean;
  wireTargetActive: boolean;
  diagnostics: readonly PreflightDiagnostic[];
  reworkCandidates: readonly WorkflowNode[];
  menuOpen: boolean;
  onToggleMenu: (open: boolean) => void;
  onSelect: (multi: boolean) => void;
  onStartDrag: (event: PointerEvent<HTMLDivElement>) => void;
  onStartWire: (event: PointerEvent<HTMLButtonElement>) => void;
  onInsertAfter: (kind: WorkflowNodeKind) => void;
  onAddParallel: () => void;
  onAddRework: (targetNodeId: NodeId) => void;
  onRequestDelete: () => void;
  onNavigateKey: (key: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight", shift: boolean) => void;
  onOpenInspector: () => void;
  cardRef?: (el: HTMLDivElement | null) => void;
}

export function WorkflowNodeCard({
  node,
  noGitMode,
  selected,
  dimmed,
  wireTargetActive,
  diagnostics,
  reworkCandidates,
  menuOpen,
  onToggleMenu,
  onSelect,
  onStartDrag,
  onStartWire,
  onInsertAfter,
  onAddParallel,
  onAddRework,
  onRequestDelete,
  onNavigateKey,
  onOpenInspector,
  cardRef,
}: WorkflowNodeCardProps) {
  const menuRootRef = useRef<HTMLDivElement>(null);
  const [showReworkPicker, setShowReworkPicker] = useState(false);

  useEffect(() => {
    if (!menuOpen) {
      setShowReworkPicker(false);
      return;
    }
    const onDown = (event: globalThis.MouseEvent) => {
      if (!menuRootRef.current?.contains(event.target as Node)) {
        onToggleMenu(false);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onToggleMenu(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen, onToggleMenu]);

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warnCount = diagnostics.filter((d) => d.severity === "warning").length;
  const statusStripe = errorCount > 0 ? "error" : warnCount > 0 ? "pending" : undefined;
  const summary = summarizeNodeCard(node, noGitMode);
  const meta = WORKFLOW_NODE_META[node.kind];
  const canDelete = meta.canDelete !== false;
  const canWireOut = node.kind !== "report";
  const canWireIn = node.kind !== "trigger";
  const canRework = (node.kind === "test" || node.kind === "review") && reworkCandidates.length > 0;
  const insertChoices = availableNodeKinds(noGitMode).filter((k) => k !== "parallel" && k !== "join");

  const badgeToneClass =
    summary.badgeTone === "ok"
      ? "bg-ok-soft text-ok"
      : summary.badgeTone === "warn"
        ? "bg-warn-soft text-warn"
        : summary.badgeTone === "blue"
          ? "bg-blue-soft text-blue"
          : "bg-hover text-muted";

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if (event.target !== event.currentTarget) return;
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight"
    ) {
      event.preventDefault();
      event.stopPropagation();
      onNavigateKey(event.key, event.shiftKey);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(false);
      onOpenInspector();
      return;
    }
    if ((event.key === "+" || event.key === "=") && canWireOut) {
      event.preventDefault();
      onToggleMenu(!menuOpen);
      return;
    }
    if ((event.key === "Backspace" || event.key === "Delete") && canDelete) {
      event.preventDefault();
      onRequestDelete();
    }
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    onSelect(event.metaKey || event.ctrlKey || event.shiftKey);
  };

  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${node.title} · ${summary.badge}`}
      data-wf-node={node.id}
      data-node-kind={node.kind}
      data-status={statusStripe}
      data-selected={selected ? "true" : undefined}
      data-dimmed={dimmed ? "true" : undefined}
      data-wire-target={wireTargetActive ? "true" : undefined}
      style={{
        left: node.position.x,
        top: node.position.y,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      }}
      onPointerDown={onStartDrag}
      onClick={handleClick}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onSelect(false);
        onOpenInspector();
      }}
      onKeyDown={handleKeyDown}
      className="task-card wf-node text-left"
    >
      {/* Input port */}
      {canWireIn && (
        <span
          aria-hidden="true"
          data-wf-port-in={node.id}
          className="wf-port wf-port-in"
        />
      )}

      {/* Header row */}
      <div className="flex items-center gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-[7px] bg-hover text-ink">
          <WorkflowNodeIcon kind={node.kind} size={13.5} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink-strong">
          {node.title}
        </span>
        {errorCount > 0 ? (
          <span
            title={diagnostics.find((d) => d.severity === "error")?.message}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-danger-soft px-1.5 py-0.5 text-[10.5px] font-medium text-danger"
          >
            <IconAlertCircle size={11} />
            {errorCount}
          </span>
        ) : warnCount > 0 ? (
          <span
            title={diagnostics.find((d) => d.severity === "warning")?.message}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-warn-soft px-1.5 py-0.5 text-[10.5px] font-medium text-warn"
          >
            <IconAlertTriangle size={11} />
            {warnCount}
          </span>
        ) : null}
      </div>

      {/* Footer summary row */}
      <div className="flex items-center gap-1.5">
        <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${badgeToneClass}`}>
          {summary.badge}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted" title={summary.detail}>
          {summary.detail}
        </span>
      </div>

      {/* Output port (drag wire) */}
      {canWireOut && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={msg("从「{title}」拖动连线", { title: node.title })}
          title={msg("拖动连线到目标步骤")}
          data-wf-port-out={node.id}
          onPointerDown={(event) => {
            event.stopPropagation();
            onStartWire(event);
          }}
          onClick={(e) => e.stopPropagation()}
          className="wf-port wf-port-out"
          style={{ left: "calc(50% + 20px)" }}
        />
      )}

      {/* Bottom "+" zero-wire step insertion & rework menu */}
      {canWireOut && (
        <div ref={menuRootRef} onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={msg("在「{title}」之后添加步骤", { title: node.title })}
            title={msg("添加下一步、并行分支或返工")}
            onClick={() => onToggleMenu(!menuOpen)}
            className="wf-card-add"
          >
            <IconPlus size={12} />
          </button>

          <MenuPresence>
            {menuOpen && (
              <div
                role="menu"
                aria-label={msg("添加步骤菜单")}
                data-placement="bottom"
                style={{ left: "50%", top: NODE_HEIGHT + 14, transform: "translateX(-50%)" }}
                className="popover-panel absolute z-40 flex w-[216px] flex-col gap-0.5 p-1.5 text-[12.5px] text-ink isolate"
              >
                <HoverHighlight />
                {!showReworkPicker ? (
                  <>
                    <div className="px-2 py-1 text-[11px] font-medium text-subtle">
                      {msg("插入下一步（自动接线）")}
                    </div>
                    {insertChoices.map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onToggleMenu(false);
                          onInsertAfter(kind);
                        }}
                        className="menu-option flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                      >
                        <WorkflowNodeIcon kind={kind} size={13.5} />
                        <span className="truncate">{WORKFLOW_NODE_META[kind].label()}</span>
                      </button>
                    ))}
                    <div className="my-1 border-t border-line" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onToggleMenu(false);
                        onAddParallel();
                      }}
                      className="menu-option flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-blue"
                    >
                      <IconGitBranch size={13.5} />
                      <span>{msg("同时执行（并行分支）")}</span>
                    </button>
                    {canRework && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => setShowReworkPicker(true)}
                        className="menu-option flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-warn"
                      >
                        <IconRotateCcw size={13.5} />
                        <span>{msg("需要返工（最多 2 次）")}</span>
                      </button>
                    )}
                    {canDelete && (
                      <>
                        <div className="my-1 border-t border-line" />
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onToggleMenu(false);
                            onRequestDelete();
                          }}
                          className="menu-option flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-danger"
                        >
                          <IconTrash size={13.5} />
                          <span>{msg("移除此步骤")}</span>
                        </button>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <div className="px-2 py-1 text-[11px] font-medium text-subtle">
                      {msg("选择返工回退目标（默认最多 2 次）")}
                    </div>
                    {reworkCandidates.map((cand) => (
                      <button
                        key={cand.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onToggleMenu(false);
                          onAddRework(cand.id);
                        }}
                        className="menu-option flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                      >
                        <WorkflowNodeIcon kind={cand.kind} size={13.5} />
                        <span className="truncate">{cand.title}</span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </MenuPresence>
        </div>
      )}
    </div>
  );
}
