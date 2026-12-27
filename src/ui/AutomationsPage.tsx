import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  bridge,
  type Automation,
  type AutomationRun,
  type AutomationRunStatus,
  type SkillTargetHost,
} from "../bridge";
import { useApp } from "../app-store";
import {
  activeWorkspaceCwd,
  AUTOMATION_SKILL_HOSTS,
  defaultParamValues,
  sortGroupItems,
  useAutomations,
} from "../automations-store";
import { relativeTime } from "../format";
import { msg, useUiLanguage } from "../locale";
import { loadRecentHarness } from "../settings";
import { applyPreviewOrder } from "../sidebar-order";
import { ansiCssColor, parseAnsi, stripAnsi } from "./ansi";
import {
  AutomationEditDrawer,
  type AutomationEditSeed,
  type AutomationTemplatePreset,
} from "./AutomationEditDrawer";
import { AutomationTemplateIcon, type AutomationTemplateKind } from "./AutomationTemplateIcon";
import { AutomationSkillCard } from "./BuiltinSkills";
import { writeClipboardText } from "./clipboard";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconChevronRight,
  IconClock,
  IconCompose,
  IconCopy,
  IconFile,
  IconFolder,
  IconMoreHorizontal,
  IconPencil,
  IconPlay,
  IconPlus,
  IconSearch,
  IconShieldQuestion,
  IconSliders,
  IconStop,
  IconTerminal,
  IconTrash,
  IconX,
} from "./Icons";
import { isImeComposing } from "./ime";
import { startListReorderDrag, type ReorderDragItem } from "./list-drag";
import { SelectionThumb } from "./SelectionMotion";
import { SettingSelect } from "./SettingSelect";
import { disambiguateProjectParents } from "./sidebar-entries";
import { useNow } from "./use-now";
import { useReorderMotion } from "./use-reorder-motion";

type ScopeFilter = "all" | "project" | "global";

const SKILL_HOSTS_SET = new Set<string>(AUTOMATION_SKILL_HOSTS.map((h) => h.id));

function isSupportedSkillHost(id: string): id is SkillTargetHost {
  return SKILL_HOSTS_SET.has(id);
}

export function resolveSelectedAutomation(
  filteredItems: readonly Automation[],
  selectedId: string | null,
): Automation | null {
  return filteredItems.find((a) => a.id === selectedId) ?? filteredItems[0] ?? null;
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h${String(minutes).padStart(2, "0")}m`;
  }
  if (totalSeconds >= 60) {
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${totalSeconds}s`;
}

function formatDurationShort(startedAt: number, endedAt?: number): string {
  if (!endedAt || endedAt < startedAt) return "";
  const sec = Math.max(1, Math.round((endedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function statusText(status: AutomationRunStatus): string {
  switch (status) {
    case "running": return msg("运行中");
    case "succeeded": return msg("成功");
    case "failed": return msg("失败");
    case "stopped": return msg("已停止");
    case "timeout": return msg("超时");
    case "interrupted": return msg("已中断");
  }
}

function statusTone(status: AutomationRunStatus): string {
  switch (status) {
    case "running": return "text-blue";
    case "succeeded": return "text-ok";
    case "failed":
    case "timeout": return "text-danger";
    case "stopped":
    case "interrupted": return "text-warn";
  }
}

function RunIcon({ status }: { status: AutomationRunStatus }) {
  const Icon = status === "succeeded" ? IconCheckCircle
    : status === "failed" || status === "timeout" ? IconAlertCircle
    : IconClock;
  return <Icon className={statusTone(status)} />;
}

function AnsiOutputView({ text }: { text: string }) {
  const spans = useMemo(() => parseAnsi(text), [text]);
  if (spans.length === 0) {
    return <span className="text-subtle">{msg("暂无输出")}</span>;
  }
  return (
    <>
      {spans.map((span, idx) => {
        const style: CSSProperties = {};
        if (span.fg) style.color = ansiCssColor(span.fg, "fg");
        if (span.bg) style.backgroundColor = ansiCssColor(span.bg, "bg");
        if (span.bold) style.fontWeight = 600;
        if (span.dim) style.opacity = 0.72;
        if (span.italic) style.fontStyle = "italic";
        if (span.underline) style.textDecoration = "underline";
        return (
          <span key={idx} style={style}>
            {span.text}
          </span>
        );
      })}
    </>
  );
}

function CopyButton({ getText, label }: { getText: () => string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      aria-label={copied ? msg("已复制") : label}
      title={copied ? msg("已复制") : label}
      onClick={async () => {
        setCopied(await writeClipboardText(getText()));
      }}
      className="automation-icon size-7"
    >
      {copied ? <IconCheck className="text-ok" /> : <IconCopy />}
    </button>
  );
}

function workingDirectory(item: Automation) {
  const cwd = item.cwd.trim();
  if (item.location === "global" && /^(?:\/|~(?:\/|$))/.test(cwd)) return cwd;
  const base = item.location === "global" ? "~" : item.projectPath || ".";
  return !cwd || cwd === "." ? base : `${base.replace(/\/$/, "")}/${cwd}`;
}

function CommandPreview({ item, onOpenFile }: { item: Automation; onOpenFile?: () => void }) {
  const directory = workingDirectory(item);
  const env = Object.entries(item.env ?? {});
  return (
    <div className="automation-console overflow-hidden">
      <div className="flex items-center gap-2 border-b border-line py-1.5 pl-4 pr-2 text-muted">
        <IconFolder />
        <span
          className="min-w-0 flex-1 break-all font-mono text-ui-sm select-text"
          title={directory}
        >
          <span className="sr-only">{msg("工作目录")} </span>
          {directory}
        </span>
        {onOpenFile && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={onOpenFile}
              title={msg("打开定义文件")}
              aria-label={msg("打开定义文件")}
              className="automation-icon size-7"
            >
              <IconFile />
            </button>
            <CopyButton getText={() => item.command} label={msg("复制命令")} />
          </div>
        )}
      </div>
      {env.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-line px-4 py-2 font-mono text-ui-sm select-text">
          {env.map(([key, value]) => (
            <span key={key} className="whitespace-pre-wrap break-all">
              <span className="text-muted">{key}=</span>{value}
            </span>
          ))}
        </div>
      )}
      <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words px-4 py-3.5 text-code leading-relaxed select-text">
        {item.command}
      </pre>
    </div>
  );
}

function RunParameters({
  item,
  values,
  onSubmit,
}: {
  item: Automation;
  values: Record<string, string>;
  onSubmit?: () => void;
}) {
  return (
    <div className="divide-y divide-line">
      {item.params.map((param) => {
        const value = values[param.key] ?? "";
        const variable = `$HELM_PARAM_${param.key}`;
        const update = (next: string) => useAutomations.getState().setParamValue(item.id, param.key, next);
        return (
          <div key={param.key} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
            <span className="min-w-0 break-all text-ui" title={variable}>
              {param.label}
              {param.required && param.type !== "boolean" && <span className="ml-1 text-danger">*</span>}
              {item.trust !== "trusted" && <span className="ml-2 font-mono text-ui-sm text-muted">{variable}</span>}
            </span>
            {param.type === "boolean" ? (
              <button
                type="button"
                role="switch"
                aria-label={param.label}
                aria-checked={value === "1"}
                onClick={() => update(value === "1" ? "" : "1")}
                className="setting-switch"
              >
                <span aria-hidden="true" />
              </button>
            ) : param.type === "select" ? (
              <SettingSelect
                ariaLabel={param.label}
                value={value}
                options={[
                  ...(param.required ? [{ value: "", label: msg("请选择…") }] : []),
                  ...(param.options ?? []).map((opt) => ({ value: opt, label: opt })),
                ]}
                onChange={update}
              />
            ) : (
              <input
                type="text"
                aria-label={param.label}
                autoFocus={Boolean(onSubmit && param.required && !value)}
                value={value}
                onKeyDown={(e) => {
                  if (onSubmit && !isImeComposing(e) && e.key === "Enter") {
                    e.preventDefault();
                    onSubmit();
                  }
                }}
                onChange={(e) => update(e.target.value)}
                placeholder={typeof param.default === "string" ? param.default : ""}
                className="drawer-field h-8 w-[220px] max-w-full px-2.5 text-ui outline-none placeholder:text-subtle"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

interface CardMenuState {
  item: Automation;
  x: number;
  y: number;
}

interface RunPromptState {
  item: Automation;
  trustFirst?: boolean;
}

function starterTemplates(): { id: AutomationTemplateKind; preset: AutomationTemplatePreset }[] {
  return [
    {
      id: "verify",
      preset: {
        name: msg("类型检查与测试"),
        command: "pnpm typecheck && pnpm test",
        cwd: ".",
        timeoutMinutes: 20,
      },
    },
    {
      id: "package",
      preset: {
        name: msg("构建项目"),
        command: "pnpm typecheck && pnpm build",
        cwd: ".",
        confirm: true,
        timeoutMinutes: 60,
      },
    },
    {
      id: "clean",
      preset: {
        name: msg("清理构建缓存"),
        command: "rm -rf dist .vite",
        cwd: ".",
        confirm: true,
        timeoutMinutes: 10,
      },
    },
  ];
}

export function AutomationsPage() {
  const language = useUiLanguage();
  const isPageActive = useApp((s) => s.tasksOpen && s.globalPage === "automations");
  const items = useAutomations((s) => s.items);
  const loaded = useAutomations((s) => s.loaded);
  const selectedId = useAutomations((s) => s.selectedId);
  const highlightedIds = useAutomations((s) => s.highlightedIds);
  const liveRuns = useAutomations((s) => s.liveRuns);
  const runsByAutomation = useAutomations((s) => s.runsByAutomation);
  const groupOrder = useAutomations((s) => s.groupOrder);
  const savedParams = useAutomations((s) => s.savedParams);
  const skillStatuses = useAutomations((s) => s.skillStatuses);
  const projectTargetsByCwd = useAutomations((s) => s.projectTargetsByCwd);

  const automationTarget = useApp((s) => s.automationTarget);
  const activeTabCwd = useApp((s) => (s.activeTabId ? s.tabs[s.activeTabId]?.cwd : s.welcomeTab?.cwd));

  const [scope, setScope] = useState<ScopeFilter>("all");
  const [query, setQuery] = useState("");
  const [editSeed, setEditSeed] = useState<AutomationEditSeed | null>(null);
  const [skillModalHost, setSkillModalHost] = useState<SkillTargetHost | null | "open">(null);
  const installForChat = skillModalHost === "open" ? null : skillModalHost;
  const [cardMenu, setCardMenu] = useState<CardMenuState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Automation | null>(null);
  const [runPrompt, setRunPrompt] = useState<RunPromptState | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [viewingRunId, setViewingRunId] = useState<string | null>(null);
  const [outputText, setOutputText] = useState("");
  const [outputTruncated, setOutputTruncated] = useState(false);
  const [cardDrag, setCardDrag] = useState<{
    groupKey: string;
    item: Automation;
    from: number;
    to: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);

  const anyRunning = Object.keys(liveRuns).length > 0;
  const now = useNow(anyRunning ? 1000 : null);

  const leftListRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const cancelDragRef = useRef<(() => void) | null>(null);
  const didDragRef = useRef(false);
  const dragMotion = useReorderMotion(cardDrag?.to);
  const outputScrollRef = useRef<HTMLDivElement>(null);
  const outputPinnedRef = useRef(true);
  const outputStateRef = useRef<{ runId: string | null; offset: number }>({ runId: null, offset: 0 });

  // Clean up transient portaled overlays if AutomationsPage goes into <Activity mode="hidden">.
  useEffect(() => {
    if (!isPageActive) {
      setCardMenu(null);
      setRunPrompt(null);
      setDeleteTarget(null);
      setSkillModalHost(null);
      setEditSeed(null);
      cancelDragRef.current?.();
    }
  }, [isPageActive]);

  // Jump to notification / inline chat card target when requested.
  useEffect(() => {
    if (!automationTarget) return;
    setScope("all");
    setQuery("");
    useAutomations.getState().select(automationTarget);
    setMobileDetailOpen(true);
    useApp.setState({ automationTarget: undefined });
    if (!useAutomations.getState().items.some((a) => a.id === automationTarget)) {
      void useAutomations.getState().refresh();
    }
  }, [automationTarget]);

  const currentWorkspaceCwd = activeTabCwd || activeWorkspaceCwd();

  useEffect(() => {
    if (!isPageActive) return;
    void useAutomations.getState().refresh();
    if (currentWorkspaceCwd) {
      void useAutomations.getState().loadProjectTargets(currentWorkspaceCwd);
    }
  }, [activeTabCwd, currentWorkspaceCwd, isPageActive]);

  // Dismiss card context menu on outside click, scroll, resize, or Escape.
  useEffect(() => {
    if (!cardMenu) return;
    const closeMenu = () => setCardMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setCardMenu(null);
      }
    };
    window.addEventListener("mousedown", closeMenu);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("scroll", closeMenu, true);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", closeMenu);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("scroll", closeMenu, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [cardMenu]);

  // Dismiss centered modals (runPrompt, deleteTarget, skillModalHost) on Escape.
  useEffect(() => {
    if (!runPrompt && !deleteTarget && skillModalHost === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (runPrompt) setRunPrompt(null);
        else if (deleteTarget) setDeleteTarget(null);
        else setSkillModalHost(null);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [deleteTarget, runPrompt, skillModalHost]);

  const currentWorkspaceTargets = currentWorkspaceCwd
    ? projectTargetsByCwd[currentWorkspaceCwd]
    : undefined;
  const canonicalWorkspaceRoot =
    currentWorkspaceTargets?.find((t) => t.isWorkspaceRoot)?.path ?? currentWorkspaceCwd;
  const currentWorkspaceTargetSet = useMemo(
    () => new Set((currentWorkspaceTargets ?? []).map((t) => t.path.replace(/\/+$/, ""))),
    [currentWorkspaceTargets],
  );

  const isInCurrentWorkspace = useCallback(
    (projectPath: string) => {
      const normProj = projectPath.replace(/\/+$/, "");
      if (currentWorkspaceTargetSet.has(normProj)) return true;
      const normWs = canonicalWorkspaceRoot?.replace(/\/+$/, "");
      if (!normWs) return true;
      return normProj === normWs || normProj.startsWith(`${normWs}/`);
    },
    [canonicalWorkspaceRoot, currentWorkspaceTargetSet],
  );

  const installedHosts = useMemo(
    () =>
      AUTOMATION_SKILL_HOSTS.filter((h) => {
        const st = skillStatuses[h.id]?.state;
        return st === "installed" || st === "updateAvailable";
      }),
    [skillStatuses],
  );

  const startAiCreateFlow = useCallback(async () => {
    const pref = useApp.getState().settings.defaultHarness;
    const harness = pref === "recent" ? loadRecentHarness() : pref;
    if (isSupportedSkillHost(harness)) {
      const fresh = await useAutomations.getState().refreshSkillHost(harness);
      const st = fresh?.state ?? useAutomations.getState().skillStatuses[harness]?.state;
      if (st !== "installed" && st !== "updateAvailable") {
        setSkillModalHost(harness);
        return;
      }
    }
    let cwd = currentWorkspaceCwd;
    if (!cwd) {
      cwd = (await bridge.pickDirectory()) ?? undefined;
    }
    if (!cwd) return;
    useApp.getState().newChat(cwd, msg("用 helm-automation 技能帮我创建一个自动化："));
  }, [currentWorkspaceCwd]);

  const targetHarnessInstalled = installedHosts.some((h) => h.id === installForChat);

  const matchesFilter = useCallback((item: Automation) => {
    if (scope === "global" && item.location !== "global") return false;
    if (scope === "project" && (
      item.location === "global" || !item.projectPath || !isInCurrentWorkspace(item.projectPath)
    )) return false;
    const q = query.trim().toLowerCase();
    return !q || [item.name, item.description, item.command, item.slug].some((v) => v.toLowerCase().includes(q));
  }, [isInCurrentWorkspace, query, scope]);

  const filteredItems = useMemo(() => items.filter(matchesFilter), [items, matchesFilter]);

  const groups = useMemo(() => {
    const globalList: Automation[] = [];
    const byProject = new Map<string, Automation[]>();
    for (const item of filteredItems) {
      if (item.location === "global" || !item.projectPath) {
        globalList.push(item);
      } else {
        const list = byProject.get(item.projectPath) ?? [];
        list.push(item);
        byProject.set(item.projectPath, list);
      }
    }
    const projectEntries = [...byProject.keys()].map((cwd) => ({
      cwd,
      name: cwd.split("/").filter(Boolean).pop() || cwd,
    }));
    const disambiguated = disambiguateProjectParents(projectEntries.map((p) => p.cwd));

    const out: { key: string; title: string; subtitle?: string; items: Automation[] }[] = [];
    if (globalList.length > 0) {
      const gKey = "global";
      out.push({
        key: gKey,
        title: msg("全局"),
        items: sortGroupItems(globalList, groupOrder[gKey]),
      });
    }
    projectEntries.sort((a, b) => {
      const aInCur = Boolean(currentWorkspaceCwd) && isInCurrentWorkspace(a.cwd);
      const bInCur = Boolean(currentWorkspaceCwd) && isInCurrentWorkspace(b.cwd);
      if (aInCur !== bInCur) return aInCur ? -1 : 1;
      return a.cwd.localeCompare(b.cwd);
    });
    for (const proj of projectEntries) {
      const gKey = `project:${proj.cwd}`;
      const list = byProject.get(proj.cwd) ?? [];
      out.push({
        key: gKey,
        title: proj.name,
        subtitle: disambiguated.get(proj.cwd),
        items: sortGroupItems(list, groupOrder[gKey]),
      });
    }
    return out;
  }, [currentWorkspaceCwd, filteredItems, groupOrder, isInCurrentWorkspace]);

  useLayoutEffect(() => () => cancelDragRef.current?.(), [groups]);

  const selected = useMemo(
    () => resolveSelectedAutomation(filteredItems, selectedId),
    [filteredItems, selectedId],
  );

  // Load run history when selected automation changes.
  useEffect(() => {
    if (!selected) {
      setViewingRunId(null);
      return;
    }
    void useAutomations.getState().loadRuns(selected.id);
  }, [selected?.id]);

  const selectedRuns = selected
    ? runsByAutomation[selected.id] ?? (selected.lastRun ? [selected.lastRun] : [])
    : [];
  const activeViewingRun: AutomationRun | undefined = useMemo(() => {
    if (!selected) return undefined;
    const live = liveRuns[selected.id];
    if (viewingRunId) {
      return selectedRuns.find((r) => r.runId === viewingRunId) ?? live ?? selectedRuns[0];
    }
    return live ?? selectedRuns[0];
  }, [liveRuns, selected, selectedRuns, viewingRunId]);

  useEffect(() => {
    setViewingRunId(null);
  }, [selected?.id, selected ? liveRuns[selected.id]?.runId : null]);

  // Poll / stream output for activeViewingRun.
  useEffect(() => {
    const runId = activeViewingRun?.runId ?? null;
    if (!runId) {
      outputStateRef.current = { runId: null, offset: 0 };
      setOutputText("");
      setOutputTruncated(false);
      return;
    }
    if (outputStateRef.current.runId !== runId) {
      outputStateRef.current = { runId, offset: 0 };
      outputPinnedRef.current = true;
      setOutputText("");
      setOutputTruncated(false);
    }

    let cancelled = false;
    let inFlight = false;

    const pull = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const curOffset = outputStateRef.current.offset;
        const chunk = await bridge.automationRunOutput(runId, curOffset);
        if (cancelled || outputStateRef.current.runId !== runId) return;
        if (chunk.truncated && curOffset > 0) {
          outputStateRef.current.offset = chunk.nextOffset;
          setOutputTruncated(true);
          setOutputText(chunk.data);
        } else if (chunk.data) {
          outputStateRef.current.offset = chunk.nextOffset;
          if (chunk.truncated) setOutputTruncated(true);
          setOutputText((prev) => prev + chunk.data);
        } else {
          outputStateRef.current.offset = chunk.nextOffset;
        }
      } catch {
        // Ignore transient read errors.
      } finally {
        inFlight = false;
      }
    };

    void pull();
    if (activeViewingRun?.status === "running") {
      const timer = setInterval(() => void pull(), 220);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }
    return () => {
      cancelled = true;
    };
  }, [activeViewingRun?.runId, activeViewingRun?.status]);

  // Silent auto-follow scroll on new output.
  useEffect(() => {
    if (!outputPinnedRef.current) return;
    const el = outputScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [outputText]);

  const paramValuesFor = useCallback(
    (item: Automation) => defaultParamValues(item, savedParams[item.id]),
    [savedParams],
  );

  const hasMissingRequiredParams = useCallback(
    (item: Automation) => {
      const vals = paramValuesFor(item);
      return item.params.some(
        (p) => p.type !== "boolean" && p.required && !(vals[p.key] ?? "").trim(),
      );
    },
    [paramValuesFor],
  );

  const executeRun = async (item: Automation, trustFirst = false) => {
    try {
      if (trustFirst && item.trust !== "trusted") {
        await useAutomations.getState().trust(item.id);
      }
      const vals = paramValuesFor(item);
      setViewingRunId(null);
      setMobileDetailOpen(true);
      await useAutomations.getState().run(item.id, vals);
      setRunPrompt(null);
    } catch (err) {
      const message =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      useApp.getState().showToast(message, "error");
    }
  };

  const requestRun = (item: Automation, opts?: { trustFirst?: boolean }) => {
    if (item.error) return;
    if (!opts?.trustFirst && item.trust !== "trusted") {
      useAutomations.getState().select(item.id);
      setMobileDetailOpen(true);
      return;
    }
    if (item.confirm || hasMissingRequiredParams(item)) {
      useAutomations.getState().select(item.id);
      setRunPrompt({ item, trustFirst: opts?.trustFirst });
      return;
    }
    void executeRun(item, opts?.trustFirst);
  };

  const handleAskAiToFix = async (item: Automation, failedRun: AutomationRun) => {
    let logTail = "";
    try {
      const chunk = await bridge.automationRunOutput(failedRun.runId, 0);
      const clean = stripAnsi(chunk.data);
      const lines = clean.split("\n");
      logTail = lines.slice(-200).join("\n").trim();
    } catch {
      logTail = stripAnsi(outputText).split("\n").slice(-200).join("\n").trim();
    }
    let targetCwd = item.projectPath || currentWorkspaceCwd;
    if (!targetCwd) {
      targetCwd = (await bridge.pickDirectory()) ?? undefined;
    }
    if (!targetCwd) return;
    const exitInfo =
      failedRun.exitCode !== undefined ? String(failedRun.exitCode) : failedRun.status;
    const draft = [
      msg("自动化脚本「{name}」运行失败，请帮我排查原因并修复：", { name: item.name }),
      `- ${msg("定义文件")}：${item.file}`,
      `- ${msg("工作目录")}：${item.cwd}`,
      `- ${msg("执行命令")}：\`${item.command}\``,
      `- ${msg("退出状态")}：${exitInfo}`,
      logTail ? `\n\`\`\`text\n${logTail}\n\`\`\`` : "",
    ]
      .filter(Boolean)
      .join("\n");
    useApp.getState().newChat(targetCwd, draft);
  };

  const openDefinitionFile = (item: Automation) => {
    const appState = useApp.getState();
    const activeTab = appState.activeTabId ? appState.tabs[appState.activeTabId] : undefined;
    const activeCwdNorm = activeTab?.cwd?.replace(/\/+$/, "");
    const activeTargets = activeTab?.cwd ? projectTargetsByCwd[activeTab.cwd] : undefined;
    const activeRootNorm =
      activeTargets?.find((t) => t.isWorkspaceRoot)?.path.replace(/\/+$/, "") ?? activeCwdNorm;
    const inActiveWorkspace = Boolean(
      activeTab &&
        item.location === "project-shared" &&
        ((activeCwdNorm && item.file.startsWith(`${activeCwdNorm}/`)) ||
          (activeRootNorm && item.file.startsWith(`${activeRootNorm}/`))),
    );
    if (activeTab && inActiveWorkspace) {
      void appState.openFileInWorkbench(item.file, { tabId: activeTab.id });
      appState.leaveTasks();
      return;
    }
    void bridge.revealPath(item.file).catch((err) => {
      const message =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      useApp.getState().showToast(message, "error");
    });
  };

  const startCardDrag = (
    event: ReactMouseEvent<HTMLElement>,
    groupKey: string,
    groupItems: Automation[],
    item: Automation,
    index: number,
  ) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || groupItems.length < 2 || query.trim()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".sidebar-row-actions")) return;
    const sourceEl = cardRefs.current.get(item.id) ?? null;
    if (!sourceEl) return;
    cancelDragRef.current?.();
    didDragRef.current = false;
    const getItems = (): ReorderDragItem[] => {
      const container = leftListRef.current;
      if (!container) return [];
      return Array.from(
        container.querySelectorAll<HTMLElement>("[data-automation-card]"),
        (element) => ({
          id: element.dataset.automationCard ?? "",
          group: element.dataset.automationGroup,
          element,
        }),
      )
        .filter((entry) => entry.id && entry.group === groupKey)
        .map(({ id, element }) => ({ id, element }));
    };
    cancelDragRef.current = startListReorderDrag(event, {
      sourceId: item.id,
      sourceIndex: index,
      sourceElement: sourceEl,
      scrollContainer: leftListRef.current,
      getItems,
      onDragStart: (info) => {
        didDragRef.current = true;
        dragMotion.start(info, item.id, getItems);
        const { left, width, height } = info.rect;
        setCardDrag({ groupKey, item, from: index, to: index, left, width, height });
      },
      onPointerMove: dragMotion.move,
      onTargetIndexChange: (to) => setCardDrag((prev) => (prev ? { ...prev, to } : null)),
      onCommit: (targetIndex) => {
        const ids = groupItems.map((a) => a.id);
        const [moved] = ids.splice(index, 1);
        ids.splice(targetIndex, 0, moved);
        useAutomations.getState().setGroupOrder(groupKey, ids);
      },
      onEnd: () => {
        cancelDragRef.current = null;
        setCardDrag(null);
      },
    });
  };

  const hasScripts = items.length > 0;
  const showDetail = mobileDetailOpen && selected !== null;
  const startScript = (template?: AutomationTemplatePreset) =>
    setEditSeed({ mode: "create", defaultProjectPath: currentWorkspaceCwd, template });
  const clearFilters = () => {
    setScope("all");
    setQuery("");
  };

  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col overflow-hidden text-ink">
      <header
        data-tauri-drag-region
        className="flex min-h-12 shrink-0 items-center gap-2 border-b border-line px-4 py-1.5"
      >
        <button
          type="button"
          onClick={() => useApp.getState().leaveTasks()}
          aria-label={msg("返回")}
          title={msg("返回会话")}
          className={`automation-icon ${showDetail ? "@max-[720px]:hidden" : ""}`}
        >
          <IconArrowLeft />
        </button>
        {showDetail && (
          <button
            type="button"
            onClick={() => setMobileDetailOpen(false)}
            title={msg("返回列表")}
            aria-label={msg("返回列表")}
            className="automation-icon @min-[720px]:hidden"
          >
            <IconArrowLeft />
          </button>
        )}
        <h1 className="shrink-0 text-[15px] font-semibold tracking-tight" data-tauri-drag-region>
          {msg("自动化")}
        </h1>

        <div className="ml-auto flex items-center gap-1">
          {hasScripts && (
            <>
              <button
                type="button"
                onClick={() => void startAiCreateFlow()}
                aria-label={msg("在对话中创建")}
                title={msg("在对话中创建")}
                className="automation-action @max-[500px]:px-2"
              >
                <IconCompose />
                <span className="@max-[500px]:hidden">{msg("在对话中创建")}</span>
              </button>
              <button
                type="button"
                onClick={() => startScript()}
                className="automation-action text-ink @max-[380px]:px-2"
                aria-label={msg("新建脚本")}
                title={msg("新建脚本")}
              >
                <IconPlus />
                <span className="@max-[380px]:hidden">{msg("新建脚本")}</span>
              </button>
              <span className="mx-1 h-4 w-px bg-line" />
            </>
          )}
          <button
            type="button"
            onClick={() => setSkillModalHost("open")}
            title={
              installedHosts.length > 0
                ? msg("AI 技能：已安装到 {hosts}", {
                    hosts: installedHosts.map((h) => h.label).join(", "),
                  })
                : msg("管理对话技能")
            }
            aria-label={msg("管理对话技能")}
            className="automation-icon"
          >
            <IconSliders size={17} />
          </button>
        </div>
      </header>

      {!loaded ? (
        <div className="flex-1" aria-busy="true" />
      ) : !hasScripts ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-10">
          <div className="my-auto w-full max-w-[588px] self-center pb-[min(10vh,96px)]">
            <h2 className="mb-5 text-[22px] font-semibold tracking-tight">{msg("新建脚本")}</h2>
            <div className="grid grid-cols-2 gap-3 @max-[460px]:grid-cols-1">
              <button type="button" onClick={() => startScript()} className="automation-start">
                <IconPlus size={19} className="text-blue" />
                {msg("空白脚本")}
              </button>
              <button type="button" onClick={() => void startAiCreateFlow()} className="automation-start">
                <IconCompose size={18} className="text-muted" />
                {msg("在对话中创建")}
              </button>
            </div>

            <h3 className="mb-2.5 mt-8 text-ui font-medium text-muted">{msg("常用模板")}</h3>
            <div className="automation-templates">
              {starterTemplates().map(({ id, preset }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => startScript(preset)}
                  className="group flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-hover"
                >
                  <AutomationTemplateIcon kind={id} />
                  <span className="flex min-w-0 flex-1 items-center justify-between gap-4 @max-[540px]:flex-col @max-[540px]:items-start @max-[540px]:gap-1">
                    <span className="text-[14px] font-medium">{preset.name}</span>
                    <code className="break-words text-ui-sm text-muted">{preset.command}</code>
                  </span>
                  <IconChevronRight size={15} className="text-subtle group-hover:text-ink" />
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <aside
            className={`flex w-[clamp(256px,24cqw,300px)] shrink-0 flex-col gap-4 border-r border-line pt-4 @max-[720px]:w-full @max-[720px]:border-r-0 ${
              showDetail ? "@max-[720px]:hidden" : ""
            }`}
          >
            <div className="space-y-2.5 px-3">
              <div className="settings-search flex h-8 items-center gap-2 rounded-lg px-2.5">
                <IconSearch size={15} className="text-muted" />
                <input
                  type="text"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label={msg("搜索脚本")}
                  placeholder={msg("搜索脚本")}
                  className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-muted"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label={msg("清除搜索")}
                    className="flex h-5 w-5 items-center justify-center rounded text-muted hover:text-ink"
                  >
                    <IconX size={13} />
                  </button>
                )}
              </div>
              <div className="seg-track flex w-full p-[3px]">
                <SelectionThumb value={scope} />
                {(
                  [
                    { id: "all", label: msg("全部") },
                    { id: "project", label: msg("当前项目") },
                    { id: "global", label: msg("全局") },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={scope === tab.id}
                    onClick={() => setScope(tab.id)}
                    className={`grow rounded-md px-1.5 py-1 text-ui-sm transition-colors ${
                      scope === tab.id ? "seg-thumb font-medium text-ink-strong" : "text-muted hover:text-ink"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
            <div ref={leftListRef} className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4">
              {groups.length === 0 ? (
                <div className="px-3 py-10 text-center text-ui text-muted">
                  <p>{msg("没有匹配的自动化脚本")}</p>
                  <button type="button" onClick={clearFilters} className="automation-action mt-2">
                    {msg("查看全部脚本")}
                  </button>
                </div>
              ) : (
                <div className="space-y-5">
                  {groups.map((group) => (
                    <section key={group.key}>
                      <h2 className="mb-1 flex items-baseline gap-1.5 px-2.5 text-ui-sm font-medium text-muted">
                        <span className="truncate">{group.title}</span>
                        {group.subtitle && <span className="truncate font-normal">{group.subtitle}</span>}
                      </h2>
                      {(cardDrag?.groupKey === group.key
                        ? applyPreviewOrder(group.items, cardDrag.from, cardDrag.to)
                        : group.items
                      ).map((item, idx) => {
                        const live = liveRuns[item.id];
                        const last = live ?? item.lastRun;
                        const needsReview = item.trust !== "trusted";
                        const openDetail = () => {
                          useAutomations.getState().select(item.id);
                          setMobileDetailOpen(true);
                        };
                        return (
                          <div
                            key={item.id}
                            data-automation-card={item.id}
                            data-automation-group={group.key}
                            data-active={selected?.id === item.id || undefined}
                            data-menu-open={cardMenu?.item.id === item.id || undefined}
                            ref={(el) => {
                              if (el) cardRefs.current.set(item.id, el);
                              else cardRefs.current.delete(item.id);
                            }}
                            onMouseDown={(e) => startCardDrag(e, group.key, group.items, item, idx)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setCardMenu({ item, x: e.clientX, y: e.clientY });
                            }}
                            className={`sidebar-row relative flex items-center gap-2 px-2.5 hover:bg-hover ${
                              cardDrag?.item.id === item.id
                                ? "pointer-events-none opacity-0"
                                : highlightedIds[item.id] ? "ring-1 ring-inset ring-blue/35" : ""
                            }`}
                          >
                            <button
                              type="button"
                              aria-current={selected?.id === item.id ? "true" : undefined}
                              title={item.error || [item.name, item.description].filter(Boolean).join("\n")}
                              onClick={(e) => {
                                if (e.detail > 0 && didDragRef.current) {
                                  didDragRef.current = false;
                                  return;
                                }
                                openDetail();
                              }}
                              className="flex min-w-0 flex-1 items-center gap-2 py-2.5 text-left text-ui after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-blue/60"
                            >
                              {item.error ? (
                                <IconAlertCircle className="text-danger" />
                              ) : live ? (
                                <span className="flex w-4 shrink-0 justify-center"><span className="pulse-dot bg-blue" /></span>
                              ) : needsReview ? (
                                <IconShieldQuestion className="text-warn" />
                              ) : last ? (
                                <RunIcon status={last.status} />
                              ) : (
                                <IconTerminal className="text-muted" />
                              )}
                              <span className="sidebar-label truncate">{item.name}</span>
                              <span className="sr-only">
                                {item.error ? msg("无法读取") : needsReview ? msg("审阅") : last ? statusText(last.status) : msg("未运行")}
                              </span>
                            </button>
                            <span className="sidebar-row-meta shrink-0 text-ui-sm tabular-nums text-muted">
                              {item.error ? (
                                <span className="text-danger">{msg("无法读取")}</span>
                              ) : live ? (
                                <span className="text-blue">{formatElapsed(now - live.startedAt)}</span>
                              ) : needsReview ? (
                                <span className="text-warn">{msg("审阅")}</span>
                              ) : last ? relativeTime(last.endedAt ?? last.startedAt) : null}
                            </span>
                            <div className="sidebar-row-actions absolute inset-y-0 right-1 flex items-center">
                              <button
                                type="button"
                                aria-label={msg("更多操作")}
                                onClick={(e) => {
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setCardMenu({ item, x: rect.left, y: rect.bottom + 4 });
                                }}
                                className="automation-icon size-6"
                              >
                                <IconMoreHorizontal />
                              </button>
                              {item.error ? (
                                <button
                                  type="button"
                                  aria-label={msg("打开定义文件")}
                                  onClick={() => openDefinitionFile(item)}
                                  className="automation-icon size-6"
                                >
                                  <IconFolder />
                                </button>
                              ) : live ? (
                                <button
                                  type="button"
                                  aria-label={msg("停止 {name}", { name: item.name })}
                                  onClick={() => void useAutomations.getState().stop(live.runId)}
                                  className="automation-icon size-6 text-danger hover:bg-danger-soft hover:text-danger"
                                >
                                  <IconStop />
                                </button>
                              ) : needsReview ? (
                                <button
                                  type="button"
                                  onClick={openDetail}
                                  aria-label={msg("审阅")}
                                  className="automation-icon size-6"
                                >
                                  <IconChevronRight />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  title={msg("运行 {name}", { name: item.name })}
                                  aria-label={msg("运行 {name}", { name: item.name })}
                                  onClick={() => requestRun(item)}
                                  className="automation-icon size-6 hover:text-blue"
                                >
                                  <IconPlay />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </section>
                  ))}
                </div>
              )}
            </div>
          </aside>

          <section
            key={selected?.id}
            className={`min-w-0 flex-1 overflow-y-auto px-6 py-6 @min-[960px]:px-10 @min-[960px]:py-8 ${
              showDetail ? "" : "@max-[720px]:hidden"
            }`}
          >
            {selected && (
              <div className="mx-auto max-w-[900px] space-y-6">
                <div className="flex items-start justify-between gap-x-4 gap-y-2 @max-[425px]:flex-col">
                  <h2
                    className="min-w-0 flex-1 break-words text-[20px] font-semibold tracking-tight"
                    title={selected.description || undefined}
                  >
                    {selected.name}
                  </h2>
                  <div className="flex shrink-0 items-center gap-1">
                    {!selected.error && (
                      <button
                        type="button"
                        onClick={() => setEditSeed({ mode: "edit", source: selected })}
                        title={msg("编辑脚本")}
                        aria-label={msg("编辑脚本")}
                        className="automation-icon"
                      >
                        <IconPencil />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={msg("更多操作")}
                      title={msg("更多操作")}
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setCardMenu({ item: selected, x: rect.right - 192, y: rect.bottom + 6 });
                      }}
                      className="automation-icon"
                    >
                      <IconMoreHorizontal size={18} />
                    </button>
                    {liveRuns[selected.id] ? (
                      <button
                        type="button"
                        onClick={() => void useAutomations.getState().stop(liveRuns[selected.id].runId)}
                        className="automation-action ml-1 bg-danger-soft text-danger hover:bg-danger/15 hover:text-danger"
                      >
                        <IconStop size={14} />
                        {msg("停止")}
                      </button>
                    ) : !selected.error && (
                      <button
                        type="button"
                        onClick={() => requestRun(selected, { trustFirst: selected.trust !== "trusted" })}
                        className="automation-primary ml-1"
                      >
                        <IconPlay size={15} />
                        {selected.trust === "trusted" ? msg("运行") : msg("信任并运行")}
                      </button>
                    )}
                  </div>
                </div>

                {/* Trust Review Banner */}
                {!selected.error && selected.trust !== "trusted" && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft/55 px-4 py-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5 text-ui text-ink">
                      <IconAlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" />
                      <div className="min-w-0">
                        <div className="font-medium">
                          {selected.trust === "changed"
                            ? msg("脚本文件已在外部修改，运行前请重新确认命令")
                            : selected.origin === "agent"
                              ? msg("这个脚本由 AI 创建，运行前请确认命令")
                              : msg("这个脚本来自仓库或外部文件，运行前请确认命令")}
                        </div>
                        <div className="mt-0.5 break-all font-mono text-ui-sm text-muted">
                          {selected.file}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void useAutomations.getState().trust(selected.id)}
                        className="automation-action bg-canvas text-ink"
                      >
                        {msg("信任")}
                      </button>
                    </div>
                  </div>
                )}

                {/* Error Banner for Malformed File */}
                {selected.error && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5 text-ui text-danger">
                      <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
                      <div className="min-w-0">
                        <div className="font-medium">{msg("定义文件无法读取")}</div>
                        <div className="mt-0.5 break-words text-ui-sm">{selected.error}</div>
                        <div className="mt-0.5 break-all font-mono text-ui-sm opacity-80">
                          {selected.file}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => openDefinitionFile(selected)}
                      className="automation-action bg-canvas text-ink"
                    >
                      {msg("打开文件")}
                    </button>
                  </div>
                )}

                {selected.command && (
                  <CommandPreview item={selected} onOpenFile={() => openDefinitionFile(selected)} />
                )}

                {selected.params.length > 0 && (
                  <div>
                    <h3 className="text-ui font-medium">{msg("参数")}</h3>
                    <RunParameters item={selected} values={paramValuesFor(selected)} />
                  </div>
                )}

                {activeViewingRun && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui text-muted">
                      <h3 className="font-medium text-ink">{msg("输出")}</h3>
                      <span className={`inline-flex items-center gap-1 ${statusTone(activeViewingRun.status)}`}>
                        <RunIcon status={activeViewingRun.status} />
                        {statusText(activeViewingRun.status)}
                      </span>
                      <span className="tabular-nums">
                        {activeViewingRun.status === "running"
                          ? formatElapsed(now - activeViewingRun.startedAt)
                          : formatDurationShort(activeViewingRun.startedAt, activeViewingRun.endedAt)}
                      </span>
                      <span title={new Date(activeViewingRun.startedAt).toLocaleString(language)}>
                        {activeViewingRun.endedAt && relativeTime(activeViewingRun.endedAt)}
                      </span>
                      {activeViewingRun.exitCode !== undefined && activeViewingRun.exitCode !== 0 && (
                        <span className="font-mono text-ui-sm">exit {activeViewingRun.exitCode}</span>
                      )}
                      {outputTruncated && <span>{msg("（已截断开头，保留最近 2 MB）")}</span>}
                      <div className="ml-auto flex items-center gap-1">
                        {(activeViewingRun.status === "failed" || activeViewingRun.status === "timeout") && (
                          <button
                            type="button"
                            onClick={() => void handleAskAiToFix(selected, activeViewingRun)}
                            className="automation-action"
                          >
                            <IconCompose />
                            {msg("在对话中排查")}
                          </button>
                        )}
                        {outputText && (
                          <CopyButton key={activeViewingRun.runId} getText={() => stripAnsi(outputText)} label={msg("复制输出")} />
                        )}
                      </div>
                    </div>
                    <div
                      ref={outputScrollRef}
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        outputPinnedRef.current =
                          el.scrollHeight - el.scrollTop - el.clientHeight < 32;
                      }}
                      className="automation-console max-h-[40vh] min-h-24 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-code leading-relaxed select-text"
                    >
                      <AnsiOutputView text={outputText} />
                    </div>
                  </div>
                )}

                {/* Configured Artifacts Section */}
                {selected.resolvedArtifacts.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-ui font-medium">{msg("产物")}</h3>
                    <div className="space-y-1.5">
                      {selected.resolvedArtifacts.map((art) => (
                        <div
                          key={art.raw}
                          className="flex items-center justify-between gap-3 text-ui-sm"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <IconFolder className="text-muted" />
                            <span
                              title={art.raw}
                              className={`truncate text-ui ${art.exists ? "text-ink" : "text-muted"}`}
                            >
                              {art.raw.split("/").filter(Boolean).pop() || art.raw}
                            </span>
                          </div>
                          {art.exists ? (
                            <button
                              type="button"
                              onClick={() =>
                                void bridge.revealPath(art.resolvedPath).catch((err) => {
                                  const message =
                                    err && typeof err === "object" && "message" in err
                                      ? String((err as { message: unknown }).message)
                                      : String(err);
                                  useApp.getState().showToast(message, "error");
                                })
                              }
                              className="automation-action"
                            >
                              {msg("在 Finder 中显示")}
                            </button>
                          ) : (
                            <span className="shrink-0 text-ui-sm text-muted">
                              {msg("尚未生成")}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {selectedRuns.length > 1 && (
                  <div className="space-y-2">
                    <h3 className="text-ui font-medium">{msg("运行记录")}</h3>
                    <div className="-mx-2.5 space-y-0.5">
                      {selectedRuns.map((run) => {
                        const isViewing = activeViewingRun?.runId === run.runId;
                        const failed = run.status === "failed" || run.status === "timeout";
                        return (
                          <div
                            key={run.runId}
                            className={`flex flex-wrap items-center rounded-lg px-2.5 text-ui transition-colors ${
                              isViewing ? "bg-active" : "hover:bg-hover"
                            }`}
                          >
                            <button
                              type="button"
                              aria-pressed={isViewing}
                              onClick={() => {
                                setViewingRunId(run.runId);
                                outputScrollRef.current?.scrollIntoView({ block: "nearest" });
                              }}
                              className="flex flex-1 flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-left text-muted"
                            >
                              <span className={`flex items-center gap-1 ${statusTone(run.status)}`}>
                                <RunIcon status={run.status} />
                                {statusText(run.status)}
                              </span>
                              <span className="tabular-nums">
                                {new Date(run.startedAt).toLocaleString(language, { dateStyle: "short", timeStyle: "medium" })}
                              </span>
                              <span className="tabular-nums">
                                {formatDurationShort(run.startedAt, run.endedAt)}
                              </span>
                              {run.exitCode !== undefined && run.exitCode !== 0 && (
                                <span className="font-mono text-ui-sm">exit {run.exitCode}</span>
                              )}
                            </button>
                            {failed && (
                              <button
                                type="button"
                                onClick={() => void handleAskAiToFix(selected, run)}
                                className="automation-icon"
                                title={msg("在对话中排查")}
                                aria-label={msg("在对话中排查")}
                              >
                                <IconCompose />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Portaled Card Context / More Menu */}
      {isPageActive &&
        cardMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="menu"
            onMouseDown={(e) => e.stopPropagation()}
            style={{
              left: Math.max(8, Math.min(cardMenu.x, window.innerWidth - 204)),
              top: Math.max(8, Math.min(cardMenu.y, window.innerHeight - 176)),
            }}
            className="popover-panel fixed z-50 w-48 p-1.5"
          >
            {!cardMenu.item.error && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = cardMenu.item;
                    setCardMenu(null);
                    setEditSeed({ mode: "edit", source: target });
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm text-ink transition-colors hover:bg-hover"
                >
                  <IconPencil size={13.5} className="text-muted" />
                  {msg("编辑")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = cardMenu.item;
                    setCardMenu(null);
                    setEditSeed({ mode: "duplicate", source: target });
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm text-ink transition-colors hover:bg-hover"
                >
                  <IconCopy size={13.5} className="text-muted" />
                  {msg("复制脚本")}
                </button>
              </>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = cardMenu.item;
                setCardMenu(null);
                openDefinitionFile(target);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm text-ink transition-colors hover:bg-hover"
            >
              <IconFolder size={13.5} className="text-muted" />
              {msg("打开定义文件")}
            </button>
            <div className="my-1 border-t border-line" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = cardMenu.item;
                setCardMenu(null);
                setDeleteTarget(target);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm text-danger transition-colors hover:bg-danger/10"
            >
              <IconTrash size={13.5} />
              {msg("删除")}
            </button>
          </div>,
          document.body,
        )}

      {/* Portaled Run Confirmation / Missing Required Parameter Modal */}
      {isPageActive &&
        runPrompt &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setRunPrompt(null);
            }}
            className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[2px]"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={
                runPrompt.item.confirm
                  ? msg("确认运行「{name}」？", { name: runPrompt.item.name })
                  : msg("补充必填参数")
              }
              onMouseDown={(e) => e.stopPropagation()}
              className="helm-modal-panel max-h-[85vh] w-[min(500px,92vw)] space-y-4 overflow-y-auto rounded-2xl border border-line-strong bg-canvas p-5 text-ink shadow-2xl"
            >
              <div className="flex items-center justify-between gap-3">
                <h3 className="min-w-0 break-words text-[16px] font-semibold text-ink">
                  {runPrompt.item.confirm
                    ? msg("确认运行「{name}」？", { name: runPrompt.item.name })
                    : msg("补充必填参数")}
                </h3>
                <button
                  type="button"
                  onClick={() => setRunPrompt(null)}
                  aria-label={msg("关闭")}
                  className="automation-icon"
                >
                  <IconX size={15} />
                </button>
              </div>

              {runPrompt.item.confirm && <CommandPreview item={runPrompt.item} />}
              {runPrompt.item.params.length > 0 && (
                <RunParameters
                  item={runPrompt.item}
                  values={paramValuesFor(runPrompt.item)}
                  onSubmit={() => {
                    if (!hasMissingRequiredParams(runPrompt.item)) {
                      void executeRun(runPrompt.item, runPrompt.trustFirst);
                    }
                  }}
                />
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setRunPrompt(null)}
                  className="automation-action"
                >
                  {msg("取消")}
                </button>
                <button
                  type="button"
                  disabled={hasMissingRequiredParams(runPrompt.item)}
                  onClick={() => void executeRun(runPrompt.item, runPrompt.trustFirst)}
                  className="automation-primary"
                >
                  <IconPlay size={15} />
                  {runPrompt.trustFirst ? msg("信任并运行") : msg("运行")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Portaled Delete Confirmation Modal */}
      {isPageActive &&
        deleteTarget &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setDeleteTarget(null);
            }}
            className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[2px]"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={msg("删除「{name}」？", { name: deleteTarget.name })}
              onMouseDown={(e) => e.stopPropagation()}
              className="helm-modal-panel w-[min(400px,92vw)] space-y-3 rounded-2xl border border-line-strong bg-canvas p-5 text-ink shadow-2xl"
            >
              <h3 className="min-w-0 break-words text-[16px] font-semibold text-ink">
                {msg("删除「{name}」？", { name: deleteTarget.name })}
              </h3>
              <p className="text-ui-sm leading-relaxed text-muted">
                {msg("将删除该自动化的定义文件及本机运行记录，此操作不可撤销。")}
              </p>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  className="automation-action"
                >
                  {msg("取消")}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const id = deleteTarget.id;
                    setDeleteTarget(null);
                    try {
                      await useAutomations.getState().remove(id);
                    } catch (err) {
                      const message =
                        err && typeof err === "object" && "message" in err
                          ? String((err as { message: unknown }).message)
                          : String(err);
                      useApp.getState().showToast(message, "error");
                    }
                  }}
                  className="automation-action bg-danger-soft text-danger hover:bg-danger/15 hover:text-danger"
                >
                  {msg("删除")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Portaled Skill Configuration Modal */}
      {isPageActive &&
        skillModalHost !== null &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setSkillModalHost(null);
            }}
            className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[2px]"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={msg("管理对话技能")}
              onMouseDown={(e) => e.stopPropagation()}
              className="helm-modal-panel flex max-h-[84vh] w-[min(580px,94vw)] flex-col overflow-hidden rounded-2xl border border-line-strong bg-canvas text-ink shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
                <h3 className="min-w-0 break-words text-[16px] font-semibold text-ink">{msg("管理对话技能")}</h3>
                <button
                  type="button"
                  onClick={() => setSkillModalHost(null)}
                  aria-label={msg("关闭")}
                  className="automation-icon"
                >
                  <IconX size={15} />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                <AutomationSkillCard embedded highlightHost={installForChat} />
              </div>
              {installForChat && (
                <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
                  <button
                    type="button"
                    disabled={!targetHarnessInstalled}
                    onClick={() => {
                      setSkillModalHost(null);
                      void startAiCreateFlow();
                    }}
                    className="automation-primary"
                  >
                    <IconCompose size={13.5} />
                    {msg("继续对话")}
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}

      {/* Drag-to-reorder floating card preview */}
      {isPageActive &&
        cardDrag &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={dragMotion.preview}
            aria-hidden="true"
            style={{ left: cardDrag.left, height: cardDrag.height, width: cardDrag.width }}
            className="reorder-preview fixed top-0 z-[100] flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 shadow-lg"
          >
            <IconTerminal className="text-muted" />
            <span className="truncate text-ui font-medium text-ink">{cardDrag.item.name}</span>
          </div>,
          document.body,
        )}

      {/* Portaled Create / Edit Slide-Over Drawer */}
      {isPageActive && editSeed && (
        <AutomationEditDrawer
          seed={editSeed}
          onClose={(saved) => {
            setEditSeed(null);
            if (!saved) return;
            if (!matchesFilter(saved)) clearFilters();
            setMobileDetailOpen(true);
          }}
        />
      )}
    </div>
  );
}
