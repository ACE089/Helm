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
import { AutomationSkillCard } from "./BuiltinSkills";
import { writeClipboardText } from "./clipboard";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconCheckCircle,
  IconCompose,
  IconCopy,
  IconFolder,
  IconMoreHorizontal,
  IconPencil,
  IconPlay,
  IconPlus,
  IconSearch,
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

function ParamSwitch({
  checked,
  ariaLabel,
  onToggle,
}: {
  checked: boolean;
  ariaLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={checked}
      onClick={onToggle}
      className="setting-switch focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60"
    >
      <span aria-hidden="true" />
    </button>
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

function starterTemplates(): { id: string; preset: AutomationTemplatePreset }[] {
  return [
    {
      id: "verify",
      preset: {
        name: msg("类型检查与测试"),
        description: msg("一键运行静态类型检查与单元测试"),
        command: "pnpm typecheck && pnpm test",
        cwd: ".",
        timeoutMinutes: 20,
      },
    },
    {
      id: "package",
      preset: {
        name: msg("构建发布产物"),
        description: msg("执行校验并构建正式发行包"),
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
        description: msg("清理本地构建产物与临时缓存"),
        command: "rm -rf dist .vite",
        cwd: ".",
        confirm: true,
        timeoutMinutes: 10,
      },
    },
  ];
}

export function AutomationsPage() {
  useUiLanguage();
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
  const skillBannerDismissed = useAutomations((s) => s.skillBannerDismissed);
  const projectTargetsByCwd = useAutomations((s) => s.projectTargetsByCwd);

  const automationTarget = useApp((s) => s.automationTarget);
  const activeTabCwd = useApp((s) => (s.activeTabId ? s.tabs[s.activeTabId]?.cwd : s.welcomeTab?.cwd));
  const activeTabHarness = useApp((s) => (s.activeTabId ? s.tabs[s.activeTabId]?.harness : undefined));
  const defaultHarnessPref = useApp((s) => s.settings.defaultHarness);

  const [scope, setScope] = useState<ScopeFilter>("all");
  const [query, setQuery] = useState("");
  const [editSeed, setEditSeed] = useState<AutomationEditSeed | null>(null);
  const [skillModalHost, setSkillModalHost] = useState<SkillTargetHost | null | "open">(null);
  const [pendingAiCreateAfterInstall, setPendingAiCreateAfterInstall] = useState(false);
  const [cardMenu, setCardMenu] = useState<CardMenuState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Automation | null>(null);
  const [runPrompt, setRunPrompt] = useState<RunPromptState | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [viewingRunId, setViewingRunId] = useState<string | null>(null);
  const [outputText, setOutputText] = useState("");
  const [outputTruncated, setOutputTruncated] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedOut, setCopiedOut] = useState(false);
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
  const copyCmdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyOutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clean up transient portaled overlays if AutomationsPage goes into <Activity mode="hidden">.
  useEffect(() => {
    if (!isPageActive) {
      setCardMenu(null);
      setRunPrompt(null);
      setDeleteTarget(null);
      setSkillModalHost(null);
      setPendingAiCreateAfterInstall(false);
      setEditSeed(null);
      cancelDragRef.current?.();
    }
  }, [isPageActive]);

  useEffect(
    () => () => {
      if (copyCmdTimerRef.current) clearTimeout(copyCmdTimerRef.current);
      if (copyOutTimerRef.current) clearTimeout(copyOutTimerRef.current);
    },
    [],
  );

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
        else if (skillModalHost !== null) {
          setSkillModalHost(null);
          setPendingAiCreateAfterInstall(false);
        }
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

  const targetNewChatHarness = useMemo(() => {
    void activeTabHarness;
    return defaultHarnessPref === "recent" ? loadRecentHarness() : defaultHarnessPref;
  }, [activeTabHarness, defaultHarnessPref]);

  const startAiCreateFlow = useCallback(async () => {
    const pref = useApp.getState().settings.defaultHarness;
    const harness = pref === "recent" ? loadRecentHarness() : pref;
    if (isSupportedSkillHost(harness)) {
      const fresh = await useAutomations.getState().refreshSkillHost(harness);
      const st = fresh?.state ?? useAutomations.getState().skillStatuses[harness]?.state;
      if (st !== "installed" && st !== "updateAvailable") {
        setPendingAiCreateAfterInstall(true);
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

  const modalTargetHost =
    skillModalHost && skillModalHost !== "open" ? skillModalHost : targetNewChatHarness;
  const targetHarnessInstalled = isSupportedSkillHost(modalTargetHost)
    ? skillStatuses[modalTargetHost]?.state === "installed" ||
      skillStatuses[modalTargetHost]?.state === "updateAvailable"
    : installedHosts.length > 0;

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (scope === "global" && item.location !== "global") return false;
      if (scope === "project") {
        if (item.location === "global" || !item.projectPath) return false;
        if (!isInCurrentWorkspace(item.projectPath)) return false;
      }
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.command.toLowerCase().includes(q) ||
        item.slug.toLowerCase().includes(q)
      );
    });
  }, [isInCurrentWorkspace, items, query, scope]);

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

  // Reset copy feedback badges when switching scripts.
  useEffect(() => {
    if (copyCmdTimerRef.current) clearTimeout(copyCmdTimerRef.current);
    if (copyOutTimerRef.current) clearTimeout(copyOutTimerRef.current);
    setCopiedCmd(false);
    setCopiedOut(false);
  }, [selected?.id]);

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
    if (target?.closest("button, input, select, a")) return;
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

  const isEmptyState = loaded && items.length === 0;
  const showSkillBanner =
    loaded && items.length > 0 && installedHosts.length === 0 && !skillBannerDismissed;
  const templates = useMemo(() => starterTemplates(), []);
  const selectedEnvEntries = selected ? Object.entries(selected.env ?? {}) : [];

  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col overflow-hidden text-ink">
      {/* Top Workbench Header Bar */}
      <header
        data-tauri-drag-region
        className="flex min-h-[48px] shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5"
      >
        <button
          type="button"
          onClick={() => useApp.getState().leaveTasks()}
          aria-label={msg("返回")}
          title={msg("返回会话")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <IconArrowLeft size={16} />
        </button>
        <h1 className="text-[15px] font-semibold tracking-tight text-ink" data-tauri-drag-region>
          {msg("自动化")}
        </h1>

        {!isEmptyState && (
          /* Native Sliding Segmented Scope Filter */
          <div className="seg-track ml-2 p-0.5">
            <SelectionThumb value={scope} />
            {(
              [
                { id: "all", label: msg("全部") },
                { id: "project", label: msg("当前项目") },
                { id: "global", label: msg("全局") },
              ] as const
            ).map((tab) => {
              const active = scope === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setScope(tab.id)}
                  className={`rounded-[6px] px-2.5 py-1 text-ui-xs transition-colors ${
                    active
                      ? "seg-thumb font-medium text-ink-strong"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          {!isEmptyState && (
            /* Search Input */
            <label className="settings-search flex h-8 w-48 items-center gap-1.5 rounded-lg px-2.5">
              <IconSearch size={13.5} className="shrink-0 text-subtle" />
              <input
                type="text"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={msg("搜索名称、命令…")}
                className="min-w-0 flex-1 bg-transparent text-ui-xs text-ink outline-none placeholder:text-subtle"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label={msg("清除搜索")}
                  className="flex h-4 w-4 items-center justify-center rounded text-muted transition-colors hover:text-ink"
                >
                  <IconX size={11.5} />
                </button>
              )}
            </label>
          )}

          {/* Skill Configuration Button (quiet borderless tool button) */}
          <button
            type="button"
            onClick={() => {
              setPendingAiCreateAfterInstall(false);
              setSkillModalHost("open");
            }}
            title={
              installedHosts.length > 0
                ? msg("AI 技能：已安装到 {hosts}", {
                    hosts: installedHosts.map((h) => h.label).join(", "),
                  })
                : msg("AI 技能：未安装（点击配置）")
            }
            aria-label={msg("管理对话技能")}
            className="relative inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconSliders size={14} />
            {installedHosts.length > 0 && (
              <span
                aria-hidden="true"
                className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-ok"
              />
            )}
          </button>

          {!isEmptyState && (
            <>
              {/* Quiet Secondary Chat-Create Action */}
              <button
                type="button"
                onClick={() => void startAiCreateFlow()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconCompose size={13.5} />
                <span>{msg("在对话中生成")}</span>
              </button>

              {/* Direct Single-Click Primary Create Button */}
              <button
                type="button"
                onClick={() =>
                  setEditSeed({ mode: "create", defaultProjectPath: currentWorkspaceCwd })
                }
                className="inline-flex h-8 items-center gap-1 rounded-lg bg-accent px-3 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90"
              >
                <IconPlus size={13.5} />
                <span>{msg("新建脚本")}</span>
              </button>
            </>
          )}
        </div>
      </header>

      {/* First-Time Empty State — Calm Editorial Workbench */}
      {isEmptyState ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-10">
          <div className="mx-auto flex max-w-[660px] flex-col">
            <div className="flex flex-col items-start">
              <div className="mb-3.5 flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-surface-2 text-muted">
                <IconTerminal size={18} />
              </div>
              <h2 className="text-[16px] font-semibold tracking-tight text-ink">
                {msg("还没有自动化脚本")}
              </h2>
              <p className="mt-1 max-w-lg text-ui-sm leading-relaxed text-muted">
                {msg("把打包、发布、检查这类重复操作存成脚本，以后点一下就能运行。")}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setEditSeed({ mode: "create", defaultProjectPath: currentWorkspaceCwd })
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90"
                >
                  <IconPlus size={13.5} />
                  {msg("新建脚本")}
                </button>
                <button
                  type="button"
                  onClick={() => void startAiCreateFlow()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line-default bg-surface-2 px-3.5 text-ui-sm font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover"
                >
                  <IconCompose size={13.5} className="text-muted" />
                  {msg("在对话中生成")}
                </button>
              </div>
            </div>

            {/* Quick Starter Templates */}
            <div className="mt-8 space-y-2.5">
              <div className="text-ui-xs font-medium text-muted">{msg("常用模板")}</div>
              <div className="grid grid-cols-3 gap-2.5 @max-[640px]:grid-cols-1">
                {templates.map(({ id, preset }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() =>
                      setEditSeed({
                        mode: "create",
                        defaultProjectPath: currentWorkspaceCwd,
                        template: preset,
                      })
                    }
                    className="automation-panel-card group flex flex-col justify-between p-3.5 text-left transition-colors hover:border-line-strong hover:bg-hover/55"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ui-sm font-medium text-ink">{preset.name}</span>
                        <IconArrowRight
                          size={13}
                          className="shrink-0 text-subtle opacity-0 transition-all group-hover:translate-x-0.5 group-hover:text-ink group-hover:opacity-100"
                        />
                      </div>
                      <p className="mt-1 line-clamp-2 text-ui-xs leading-relaxed text-muted">
                        {preset.description}
                      </p>
                    </div>
                    <div className="mt-3 truncate rounded-md bg-code-block px-2 py-1 font-mono text-code-sm text-muted">
                      $ {preset.command}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Quiet Compact Skill Status Bar (replaces the noisy 6-row installer wall) */}
            <div className="automation-panel-card mt-5 flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    installedHosts.length > 0 ? "bg-ok" : "bg-subtle/60"
                  }`}
                />
                <div className="min-w-0">
                  <div className="truncate text-ui-xs font-medium text-ink">
                    {installedHosts.length > 0
                      ? msg("AI 技能：已安装到 {hosts}", {
                          hosts: installedHosts.map((h) => h.label).join(", "),
                        })
                      : msg("对话创建技能尚未安装")}
                  </div>
                  <div className="truncate text-ui-xs text-muted">
                    {msg("安装后可在任意会话中描述流程并保存为脚本，由你审阅确认后再运行。")}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPendingAiCreateAfterInstall(false);
                  setSkillModalHost("open");
                }}
                className="shrink-0 rounded-lg border border-line-default bg-canvas px-3 py-1 text-ui-xs font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover"
              >
                {installedHosts.length > 0 ? msg("管理技能") : msg("配置技能")}
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Split Master-Detail Workbench Body */
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Left Script List */}
          <aside
            ref={leftListRef}
            className="flex w-[300px] shrink-0 flex-col overflow-y-auto border-r border-line px-2.5 py-3 @max-[720px]:w-full @max-[720px]:border-r-0"
          >
            {showSkillBanner && (
              <div className="automation-panel-card mb-3 flex items-center gap-2 px-3 py-2 text-ui-xs">
                <IconTerminal size={13.5} className="shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate text-muted">
                  {msg("支持在对话中生成脚本")}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setPendingAiCreateAfterInstall(false);
                    setSkillModalHost("open");
                  }}
                  className="shrink-0 font-medium text-ink underline-offset-2 hover:underline"
                >
                  {msg("配置")}
                </button>
                <button
                  type="button"
                  onClick={() => useAutomations.getState().dismissSkillBanner()}
                  aria-label={msg("关闭提示")}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={11.5} />
                </button>
              </div>
            )}

            {groups.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center px-4 py-12 text-center">
                <p className="text-ui-sm text-muted">{msg("没有匹配的自动化脚本")}</p>
                {(scope !== "all" || query.trim()) && (
                  <button
                    type="button"
                    onClick={() => {
                      setScope("all");
                      setQuery("");
                    }}
                    className="mt-2 rounded-lg px-2.5 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    {msg("查看全部脚本")}
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                {groups.map((group) => (
                  <section key={group.key} className="space-y-1">
                    <div className="flex items-center justify-between gap-1.5 px-2 pb-0.5 text-ui-xs font-medium text-muted">
                      <div className="flex min-w-0 items-baseline gap-1.5">
                        <span className="truncate">{group.title}</span>
                        {group.subtitle && (
                          <span className="truncate text-[11px] font-normal text-subtle">
                            {group.subtitle}
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 tabular-nums text-[11px] font-normal text-subtle">
                        {group.items.length}
                      </span>
                    </div>

                    <div className="space-y-1">
                      {(cardDrag?.groupKey === group.key
                        ? applyPreviewOrder(group.items, cardDrag.from, cardDrag.to)
                        : group.items
                      ).map((item, idx) => {
                        const isSelected = selected?.id === item.id;
                        const live = liveRuns[item.id];
                        const last = live ?? item.lastRun;
                        const highlighted = Boolean(highlightedIds[item.id]);
                        const isBeingDragged = cardDrag?.item.id === item.id;
                        return (
                          <div
                            key={item.id}
                            data-automation-card={item.id}
                            data-automation-group={group.key}
                            data-selected={isSelected || undefined}
                            ref={(el) => {
                              if (el) cardRefs.current.set(item.id, el);
                              else cardRefs.current.delete(item.id);
                            }}
                            onMouseDown={(e) => startCardDrag(e, group.key, group.items, item, idx)}
                            onClick={(e) => {
                              if (e.detail > 0 && didDragRef.current) {
                                didDragRef.current = false;
                                return;
                              }
                              useAutomations.getState().select(item.id);
                              setMobileDetailOpen(true);
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setCardMenu({ item, x: e.clientX, y: e.clientY });
                            }}
                            className={`automation-list-item group/card relative cursor-pointer px-2.5 py-2 ${
                              isBeingDragged
                                ? "pointer-events-none border-dashed border-line-strong opacity-0"
                                : highlighted
                                  ? "ring-1 ring-ink/25 bg-active/55"
                                  : ""
                            }`}
                          >
                            <div className="flex items-center gap-1">
                              <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-ink">
                                {item.name}
                              </span>

                              <button
                                type="button"
                                aria-label={msg("更多操作")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setCardMenu({ item, x: rect.left, y: rect.bottom + 4 });
                                }}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/card:opacity-100 focus-visible:opacity-100"
                              >
                                <IconMoreHorizontal size={13.5} />
                              </button>

                              {item.error ? (
                                <button
                                  type="button"
                                  title={item.error}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openDefinitionFile(item);
                                  }}
                                  className="shrink-0 rounded-md px-1.5 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/10"
                                >
                                  {msg("无法读取")}
                                </button>
                              ) : live ? (
                                <button
                                  type="button"
                                  aria-label={msg("停止 {name}", { name: item.name })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void useAutomations.getState().stop(live.runId);
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/15"
                                >
                                  <IconStop size={11} />
                                  <span>{msg("停止")}</span>
                                </button>
                              ) : item.trust !== "trusted" ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    useAutomations.getState().select(item.id);
                                    setMobileDetailOpen(true);
                                  }}
                                  className="shrink-0 rounded-md bg-warn-soft px-1.5 py-0.5 text-ui-xs font-medium text-warn transition-opacity hover:opacity-90"
                                >
                                  {msg("审阅")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  title={msg("运行 {name}", { name: item.name })}
                                  aria-label={msg("运行 {name}", { name: item.name })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    requestRun(item);
                                  }}
                                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                                >
                                  <IconPlay size={12} />
                                </button>
                              )}
                            </div>

                            <div className="mt-0.5 truncate font-mono text-code-sm text-muted">
                              {item.command || item.file}
                            </div>

                            <div className="mt-1 flex items-center gap-1.5 text-ui-xs">
                              {item.error ? (
                                <span className="truncate text-danger" title={item.error}>
                                  {item.error}
                                </span>
                              ) : live ? (
                                <span className="inline-flex items-center gap-1.5 font-medium tabular-nums text-blue">
                                  <span className="pulse-dot bg-blue" />
                                  {msg("运行中")} {formatElapsed(now - live.startedAt)}
                                </span>
                              ) : last ? (
                                <span className="inline-flex items-center gap-1 text-subtle">
                                  <span className={statusTone(last.status)}>
                                    {last.status === "succeeded"
                                      ? "✓"
                                      : last.status === "failed"
                                        ? "✕"
                                        : "•"}{" "}
                                    {statusText(last.status)}
                                  </span>
                                  <span>· {relativeTime(last.endedAt ?? last.startedAt)}</span>
                                  {last.endedAt && (
                                    <span className="tabular-nums">
                                      · {formatDurationShort(last.startedAt, last.endedAt)}
                                    </span>
                                  )}
                                </span>
                              ) : (
                                <span className="text-subtle">{msg("未运行")}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </aside>

          {/* Right Detail & Console Pane */}
          <section
            className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-transparent @max-[720px]:absolute @max-[720px]:inset-0 @max-[720px]:z-20 @max-[720px]:bg-canvas ${
              mobileDetailOpen ? "" : "@max-[720px]:hidden"
            }`}
          >
            {!selected ? (
              <div className="flex flex-1 items-center justify-center px-6 text-center text-ui-sm text-muted">
                {filteredItems.length === 0
                  ? msg("没有匹配的自动化脚本")
                  : msg("从左侧选择一个自动化脚本查看详情")}
              </div>
            ) : (
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
                {/* Narrow-window back button */}
                <div className="hidden @max-[720px]:block">
                  <button
                    type="button"
                    onClick={() => setMobileDetailOpen(false)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconArrowLeft size={13.5} />
                    {msg("返回列表")}
                  </button>
                </div>

                {/* Detail Header + Direct Primary Actions */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[18px] font-semibold tracking-tight text-ink">
                        {selected.name}
                      </h2>
                      {liveRuns[selected.id] && (
                        <span className="inline-flex items-center gap-1.5 rounded-md bg-blue-soft px-2 py-0.5 text-ui-xs font-medium tabular-nums text-blue">
                          <span className="pulse-dot bg-blue" />
                          {msg("运行中")} {formatElapsed(now - liveRuns[selected.id].startedAt)}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-ui-xs text-muted">
                      <span>
                        {selected.location === "global"
                          ? msg("全局")
                          : `${selected.projectPath?.split("/").filter(Boolean).pop() ?? ""} · ${
                              selected.location === "project-shared"
                                ? msg("随仓库共享")
                                : msg("仅本机")
                            }`}
                      </span>
                      {selected.origin === "agent" && <span>· {msg("对话生成")}</span>}
                      {selected.timeoutMinutes && (
                        <span>· {msg("超时 {minutes} 分钟", { minutes: selected.timeoutMinutes })}</span>
                      )}
                      {selected.confirm && <span>· {msg("运行前弹窗确认")}</span>}
                    </div>
                    {selected.description && (
                      <p className="mt-2 text-ui-sm leading-relaxed text-muted">
                        {selected.description}
                      </p>
                    )}
                  </div>

                  {/* Top-Right Workbench Action Cluster */}
                  <div className="flex shrink-0 items-center gap-1.5">
                    {selected.error ? (
                      <button
                        type="button"
                        onClick={() => openDefinitionFile(selected)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconFolder size={13.5} />
                        {msg("打开文件")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setEditSeed({ mode: "edit", source: selected })}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconPencil size={13.5} />
                        {msg("编辑")}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={msg("更多操作")}
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setCardMenu({
                          item: selected,
                          x: rect.right - 192,
                          y: rect.bottom + 6,
                        });
                      }}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconMoreHorizontal size={15} />
                    </button>

                    {liveRuns[selected.id] ? (
                      <button
                        type="button"
                        onClick={() =>
                          void useAutomations.getState().stop(liveRuns[selected.id].runId)
                        }
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-danger px-3.5 text-ui-xs font-medium text-white transition-opacity hover:opacity-90"
                      >
                        <IconStop size={12} />
                        {msg("停止")}
                      </button>
                    ) : !selected.error && selected.trust !== "trusted" ? (
                      <button
                        type="button"
                        onClick={() => requestRun(selected, { trustFirst: true })}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90"
                      >
                        <IconPlay size={12} />
                        {msg("信任并运行")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(selected.error)}
                        onClick={() => requestRun(selected)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
                      >
                        <IconPlay size={12} />
                        {msg("运行")}
                      </button>
                    )}
                  </div>
                </div>

                {/* Trust Review Banner */}
                {!selected.error && selected.trust !== "trusted" && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft/55 px-4 py-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5 text-ui-sm text-ink">
                      <IconAlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" />
                      <div className="min-w-0">
                        <div className="font-medium">
                          {selected.trust === "changed"
                            ? msg("脚本文件已在外部修改，运行前请重新确认命令")
                            : selected.origin === "agent"
                              ? msg("这个脚本由 AI 创建，运行前请确认命令")
                              : msg("这个脚本来自仓库或外部文件，运行前请确认命令")}
                        </div>
                        <div className="mt-0.5 break-all font-mono text-code-sm text-muted">
                          {selected.file}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void useAutomations.getState().trust(selected.id)}
                        className="rounded-lg border border-line-default bg-canvas px-3 py-1.5 text-ui-xs font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover"
                      >
                        {msg("信任")}
                      </button>
                    </div>
                  </div>
                )}

                {/* Error Banner for Malformed File */}
                {selected.error && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5 text-ui-sm text-danger">
                      <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
                      <div className="min-w-0">
                        <div className="font-medium">{msg("定义文件无法读取")}</div>
                        <div className="mt-0.5 text-ui-xs">{selected.error}</div>
                        <div className="mt-0.5 break-all font-mono text-code-sm opacity-80">
                          {selected.file}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => openDefinitionFile(selected)}
                      className="shrink-0 rounded-lg border border-line-default bg-canvas px-3 py-1.5 text-ui-xs font-medium text-ink transition-colors hover:bg-hover"
                    >
                      {msg("打开文件")}
                    </button>
                  </div>
                )}

                {/* Command & Environment Inspector (always surfaces env overrides for trust review) */}
                {selected.command && (
                  <div className="automation-console overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2 text-ui-xs text-muted">
                      <span className="min-w-0 truncate font-mono">
                        {msg("工作目录")}：{selected.cwd || "."}
                        {selected.projectPath ? ` (${selected.projectPath})` : ""}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => openDefinitionFile(selected)}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          <IconFolder size={12} />
                          <span>{msg("定义文件")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void writeClipboardText(selected.command);
                            setCopiedCmd(true);
                            if (copyCmdTimerRef.current) clearTimeout(copyCmdTimerRef.current);
                            copyCmdTimerRef.current = setTimeout(() => setCopiedCmd(false), 1500);
                          }}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {copiedCmd ? (
                            <IconCheck size={12} className="text-ok" />
                          ) : (
                            <IconCopy size={12} />
                          )}
                          <span>{copiedCmd ? msg("已复制") : msg("复制命令")}</span>
                        </button>
                      </div>
                    </div>

                    {selectedEnvEntries.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3.5 py-2">
                        <span className="text-[11px] font-medium text-muted">ENV</span>
                        {selectedEnvEntries.map(([k, v]) => (
                          <span
                            key={k}
                            className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-code-sm text-ink select-text"
                          >
                            {k}={v}
                          </span>
                        ))}
                      </div>
                    )}

                    <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words px-3.5 py-3 font-mono text-code leading-[1.55] text-ink select-text">
                      $ {selected.command}
                    </pre>
                  </div>
                )}

                {/* Runtime Parameters Card */}
                {selected.params.length > 0 && (
                  <div className="automation-panel-card p-3.5">
                    <div className="mb-2.5 text-ui-xs font-medium text-muted">{msg("参数")}</div>
                    <div className="space-y-2.5">
                      {selected.params.map((param) => {
                        const values = paramValuesFor(selected);
                        const val = values[param.key] ?? "";
                        return (
                          <div
                            key={param.key}
                            className="flex flex-wrap items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <span className="text-ui-sm text-ink">
                                {param.label}
                                {param.required && param.type !== "boolean" && (
                                  <span className="ml-1 text-danger">*</span>
                                )}
                              </span>
                              <span className="ml-2 font-mono text-code-sm text-subtle">
                                $HELM_PARAM_{param.key}
                              </span>
                            </div>
                            {param.type === "boolean" ? (
                              <ParamSwitch
                                checked={val === "1"}
                                ariaLabel={param.label}
                                onToggle={() =>
                                  useAutomations
                                    .getState()
                                    .setParamValue(selected.id, param.key, val === "1" ? "" : "1")
                                }
                              />
                            ) : param.type === "select" ? (
                              <SettingSelect
                                ariaLabel={param.label}
                                value={val}
                                options={[
                                  ...(param.required
                                    ? [{ value: "", label: msg("请选择…") }]
                                    : []),
                                  ...(param.options ?? []).map((opt) => ({
                                    value: opt,
                                    label: opt,
                                  })),
                                ]}
                                onChange={(next) =>
                                  useAutomations
                                    .getState()
                                    .setParamValue(selected.id, param.key, next)
                                }
                              />
                            ) : (
                              <input
                                type="text"
                                value={val}
                                onChange={(e) =>
                                  useAutomations
                                    .getState()
                                    .setParamValue(selected.id, param.key, e.target.value)
                                }
                                placeholder={typeof param.default === "string" ? param.default : ""}
                                className="drawer-field h-8 w-56 px-2.5 text-ui-sm outline-none placeholder:text-subtle"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Output Console */}
                <div className="automation-console flex flex-col overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2 text-ui-xs text-muted">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink">{msg("输出")}</span>
                      {activeViewingRun && (
                        <>
                          <span className={`font-medium ${statusTone(activeViewingRun.status)}`}>
                            {statusText(activeViewingRun.status)}
                          </span>
                          <span>· {relativeTime(activeViewingRun.endedAt ?? activeViewingRun.startedAt)}</span>
                          {activeViewingRun.endedAt && (
                            <span className="tabular-nums">
                              · {formatDurationShort(activeViewingRun.startedAt, activeViewingRun.endedAt)}
                            </span>
                          )}
                          {activeViewingRun.exitCode !== undefined && (
                            <span className="font-mono">· exit {activeViewingRun.exitCode}</span>
                          )}
                        </>
                      )}
                      {outputTruncated && (
                        <span className="text-subtle">{msg("（已截断开头，保留最近 2 MB）")}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {activeViewingRun &&
                        (activeViewingRun.status === "failed" ||
                          activeViewingRun.status === "timeout") && (
                          <button
                            type="button"
                            onClick={() => void handleAskAiToFix(selected, activeViewingRun)}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                          >
                            <IconCompose size={12} />
                            <span>{msg("在对话中排查")}</span>
                          </button>
                        )}
                      {outputText && (
                        <button
                          type="button"
                          onClick={() => {
                            void writeClipboardText(stripAnsi(outputText));
                            setCopiedOut(true);
                            if (copyOutTimerRef.current) clearTimeout(copyOutTimerRef.current);
                            copyOutTimerRef.current = setTimeout(() => setCopiedOut(false), 1500);
                          }}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {copiedOut ? (
                            <IconCheck size={12} className="text-ok" />
                          ) : (
                            <IconCopy size={12} />
                          )}
                          <span>{copiedOut ? msg("已复制") : msg("复制")}</span>
                        </button>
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
                    className={`max-h-80 overflow-y-auto whitespace-pre-wrap break-words p-3.5 font-mono text-code leading-[1.55] text-ink select-text ${
                      activeViewingRun ? "min-h-36" : "min-h-24"
                    }`}
                  >
                    <AnsiOutputView text={outputText} />
                  </div>
                </div>

                {/* Configured Artifacts Section */}
                {selected.resolvedArtifacts.length > 0 && (
                  <div className="automation-panel-card p-3.5">
                    <div className="mb-2 text-ui-xs font-medium text-muted">{msg("产物")}</div>
                    <div className="space-y-1.5">
                      {selected.resolvedArtifacts.map((art) => (
                        <div
                          key={art.raw}
                          className="flex items-center justify-between gap-3 text-ui-sm"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <IconFolder
                              size={14}
                              className={`shrink-0 ${art.exists ? "text-muted" : "text-subtle"}`}
                            />
                            <span
                              className={`truncate font-mono text-code-sm ${
                                art.exists ? "text-ink" : "text-muted"
                              }`}
                            >
                              {art.raw.split("/").filter(Boolean).pop() || art.raw}
                            </span>
                            <span className="truncate font-mono text-code-sm text-subtle">
                              {art.raw}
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
                              className="shrink-0 rounded-lg px-2.5 py-1 text-ui-xs font-medium text-ink transition-colors hover:bg-hover"
                            >
                              {msg("在 Finder 中显示")}
                            </button>
                          ) : (
                            <span className="shrink-0 text-ui-xs text-subtle">
                              {msg("尚未生成")}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Run History */}
                {selectedRuns.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-ui-xs font-medium text-muted">{msg("运行记录")}</div>
                    <div className="automation-panel-card divide-y divide-line overflow-hidden">
                      {selectedRuns.map((run) => {
                        const isViewing = activeViewingRun?.runId === run.runId;
                        const failed = run.status === "failed" || run.status === "timeout";
                        return (
                          <div
                            key={run.runId}
                            onClick={() => setViewingRunId(run.runId)}
                            className={`flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-ui-xs transition-colors hover:bg-hover/65 ${
                              isViewing ? "bg-active/65" : ""
                            }`}
                          >
                            <div className="flex items-center gap-2.5">
                              <span className={`font-medium ${statusTone(run.status)}`}>
                                {run.status === "succeeded" ? (
                                  <IconCheckCircle size={12.5} className="mr-1 inline align-[-2px]" />
                                ) : failed ? (
                                  <IconAlertCircle size={12.5} className="mr-1 inline align-[-2px]" />
                                ) : null}
                                {statusText(run.status)}
                              </span>
                              <span className="text-muted">
                                {relativeTime(run.endedAt ?? run.startedAt)}
                              </span>
                              {run.endedAt && (
                                <span className="tabular-nums text-subtle">
                                  {formatDurationShort(run.startedAt, run.endedAt)}
                                </span>
                              )}
                              {run.exitCode !== undefined && run.exitCode !== 0 && (
                                <span className="font-mono text-subtle">exit {run.exitCode}</span>
                              )}
                            </div>
                            {failed && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleAskAiToFix(selected, run);
                                }}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                              >
                                <IconCompose size={11.5} />
                                {msg("在对话中排查")}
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
              className="helm-modal-panel w-[min(460px,92vw)] space-y-3.5 rounded-2xl border border-line-strong bg-canvas p-5 text-ink shadow-2xl"
            >
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-[15px] font-semibold text-ink">
                  {runPrompt.item.confirm
                    ? msg("确认运行「{name}」？", { name: runPrompt.item.name })
                    : msg("补充必填参数")}
                </h3>
                <button
                  type="button"
                  onClick={() => setRunPrompt(null)}
                  aria-label={msg("关闭")}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={15} />
                </button>
              </div>

              {runPrompt.item.params.length > 0 && (
                <div className="space-y-2.5">
                  {runPrompt.item.params.map((param) => {
                    const val = paramValuesFor(runPrompt.item)[param.key] ?? "";
                    return (
                      <div key={param.key} className="flex items-center justify-between gap-3">
                        <label className="text-ui-sm text-ink">
                          {param.label}
                          {param.required && param.type !== "boolean" && (
                            <span className="ml-1 text-danger">*</span>
                          )}
                        </label>
                        {param.type === "boolean" ? (
                          <ParamSwitch
                            checked={val === "1"}
                            ariaLabel={param.label}
                            onToggle={() =>
                              useAutomations
                                .getState()
                                .setParamValue(
                                  runPrompt.item.id,
                                  param.key,
                                  val === "1" ? "" : "1",
                                )
                            }
                          />
                        ) : param.type === "select" ? (
                          <SettingSelect
                            ariaLabel={param.label}
                            value={val}
                            options={[
                              ...(param.required
                                ? [{ value: "", label: msg("请选择…") }]
                                : []),
                              ...(param.options ?? []).map((opt) => ({
                                value: opt,
                                label: opt,
                              })),
                            ]}
                            onChange={(next) =>
                              useAutomations
                                .getState()
                                .setParamValue(runPrompt.item.id, param.key, next)
                            }
                          />
                        ) : (
                          <input
                            type="text"
                            autoFocus={param.required && !val}
                            value={val}
                            onKeyDown={(e) => {
                              if (
                                !isImeComposing(e) &&
                                e.key === "Enter" &&
                                !hasMissingRequiredParams(runPrompt.item)
                              ) {
                                e.preventDefault();
                                void executeRun(runPrompt.item, runPrompt.trustFirst);
                              }
                            }}
                            onChange={(e) =>
                              useAutomations
                                .getState()
                                .setParamValue(runPrompt.item.id, param.key, e.target.value)
                            }
                            className="drawer-field h-8 w-52 px-2.5 text-ui-sm outline-none"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {runPrompt.item.confirm && (
                <div className="automation-console overflow-hidden">
                  {Object.keys(runPrompt.item.env ?? {}).length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
                      <span className="text-[11px] font-medium text-muted">ENV</span>
                      {Object.entries(runPrompt.item.env ?? {}).map(([k, v]) => (
                        <span
                          key={k}
                          className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-code-sm text-ink"
                        >
                          {k}={v}
                        </span>
                      ))}
                    </div>
                  )}
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-code-sm text-ink">
                    $ {runPrompt.item.command}
                  </pre>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setRunPrompt(null)}
                  className="rounded-lg px-3 py-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  {msg("取消")}
                </button>
                <button
                  type="button"
                  disabled={hasMissingRequiredParams(runPrompt.item)}
                  onClick={() => void executeRun(runPrompt.item, runPrompt.trustFirst)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
                >
                  <IconPlay size={12} />
                  {msg("运行")}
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
              <h3 className="text-[15px] font-semibold text-ink">
                {msg("删除「{name}」？", { name: deleteTarget.name })}
              </h3>
              <p className="text-ui-sm leading-relaxed text-muted">
                {msg("将删除该自动化的定义文件及本机运行记录，此操作不可撤销。")}
              </p>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  className="rounded-lg px-3 py-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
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
                  className="rounded-lg bg-danger px-3.5 py-1.5 text-ui-sm font-medium text-white transition-opacity hover:opacity-90"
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
              if (e.target === e.currentTarget) {
                setSkillModalHost(null);
                setPendingAiCreateAfterInstall(false);
              }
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
                <h3 className="text-[15px] font-semibold text-ink">{msg("管理对话技能")}</h3>
                <button
                  type="button"
                  onClick={() => {
                    setSkillModalHost(null);
                    setPendingAiCreateAfterInstall(false);
                  }}
                  aria-label={msg("关闭")}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={15} />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                {pendingAiCreateAfterInstall && (
                  <div className="mb-3.5 rounded-lg border border-line bg-surface px-3.5 py-2.5 text-ui-xs text-muted">
                    {msg("请先为当前默认对话环境安装 Helm Automation 技能，安装后即可在对话里让 AI 自动创建脚本。")}
                  </div>
                )}
                <AutomationSkillCard
                  embedded
                  highlightHost={skillModalHost === "open" ? null : skillModalHost}
                />
              </div>
              {pendingAiCreateAfterInstall && (
                <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
                  <button
                    type="button"
                    disabled={!targetHarnessInstalled}
                    onClick={() => {
                      setSkillModalHost(null);
                      setPendingAiCreateAfterInstall(false);
                      void startAiCreateFlow();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
                  >
                    <IconCompose size={13.5} />
                    {msg("继续创建对话")}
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
            className="reorder-preview fixed top-0 z-[100] flex flex-col justify-center rounded-xl border border-line-strong bg-surface px-3 py-2 shadow-xl"
          >
            <span className="truncate text-ui-sm font-medium text-ink">{cardDrag.item.name}</span>
            <div className="mt-0.5 truncate font-mono text-code-sm text-muted">
              {cardDrag.item.command || cardDrag.item.file}
            </div>
          </div>,
          document.body,
        )}

      {/* Portaled Create / Edit Slide-Over Drawer */}
      {isPageActive && editSeed && (
        <AutomationEditDrawer seed={editSeed} onClose={() => setEditSeed(null)} />
      )}
    </div>
  );
}
