import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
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
import { parseAnsi, stripAnsi } from "./ansi";
import { AutomationEditDrawer, type AutomationEditSeed } from "./AutomationEditDrawer";
import { AutomationSkillCard } from "./BuiltinSkills";
import { writeClipboardText } from "./clipboard";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconAutomation,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconCopy,
  IconFolder,
  IconMoreHorizontal,
  IconPencil,
  IconPlay,
  IconPlus,
  IconSearch,
  IconSparkles,
  IconStop,
  IconTrash,
  IconX,
} from "./Icons";
import { startListReorderDrag, type ReorderDragItem } from "./list-drag";
import { disambiguateProjectParents } from "./sidebar-entries";
import { useNow } from "./use-now";

type ScopeFilter = "all" | "project" | "global";

const SKILL_HOSTS_SET = new Set<string>(AUTOMATION_SKILL_HOSTS.map((h) => h.id));

function isSupportedSkillHost(id: string): id is SkillTargetHost {
  return SKILL_HOSTS_SET.has(id);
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

function focusMainComposerAtEnd(): void {
  requestAnimationFrame(() => {
    const editor = document.querySelector<HTMLElement>(
      '[data-find-scope="main_chat"] [contenteditable="true"]',
    );
    if (!editor) return;
    editor.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  });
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
        if (span.fg) style.color = span.fg;
        if (span.bg) style.backgroundColor = span.bg;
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

interface CardMenuState {
  item: Automation;
  x: number;
  y: number;
}

interface RunPromptState {
  item: Automation;
  trustFirst?: boolean;
}

export function AutomationsPage() {
  useUiLanguage();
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

  const automationTarget = useApp((s) => s.automationTarget);
  const activeTabCwd = useApp((s) => (s.activeTabId ? s.tabs[s.activeTabId]?.cwd : s.welcomeTab?.cwd));
  const defaultHarnessPref = useApp((s) => s.settings.defaultHarness);

  const [scope, setScope] = useState<ScopeFilter>("all");
  const [query, setQuery] = useState("");
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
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

  const anyRunning = Object.keys(liveRuns).length > 0;
  const now = useNow(anyRunning ? 1000 : null);

  const createMenuRef = useRef<HTMLDivElement>(null);
  const leftListRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const outputScrollRef = useRef<HTMLDivElement>(null);
  const outputPinnedRef = useRef(true);
  const outputStateRef = useRef<{ runId: string | null; offset: number }>({ runId: null, offset: 0 });

  // Jump to notification / inline chat card target when requested.
  useEffect(() => {
    if (!automationTarget) return;
    useAutomations.getState().select(automationTarget);
    setMobileDetailOpen(true);
    useApp.setState({ automationTarget: undefined });
  }, [automationTarget]);

  useEffect(() => {
    void useAutomations.getState().refresh();
  }, [activeTabCwd]);

  useEffect(() => {
    if (!createMenuOpen && !cardMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        createMenuOpen &&
        createMenuRef.current &&
        !createMenuRef.current.contains(event.target as Node)
      ) {
        setCreateMenuOpen(false);
      }
      if (cardMenu) {
        setCardMenu(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [createMenuOpen, cardMenu]);

  const currentWorkspaceCwd = activeTabCwd || activeWorkspaceCwd();

  const installedHosts = useMemo(
    () =>
      AUTOMATION_SKILL_HOSTS.filter((h) => {
        const st = skillStatuses[h.id]?.state;
        return st === "installed" || st === "updateAvailable";
      }),
    [skillStatuses],
  );

  const targetNewChatHarness = useMemo(() => {
    return defaultHarnessPref === "recent" ? loadRecentHarness() : defaultHarnessPref;
  }, [defaultHarnessPref]);

  const startAiCreateFlow = useCallback(async () => {
    setCreateMenuOpen(false);
    const harness = targetNewChatHarness;
    if (isSupportedSkillHost(harness)) {
      const st = useAutomations.getState().skillStatuses[harness]?.state;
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
    focusMainComposerAtEnd();
  }, [currentWorkspaceCwd, targetNewChatHarness]);

  // If user installed the missing target harness inside the modal during "让 AI 创建", offer instant continue!
  const targetHarnessInstalled = isSupportedSkillHost(targetNewChatHarness)
    ? skillStatuses[targetNewChatHarness]?.state === "installed" ||
      skillStatuses[targetNewChatHarness]?.state === "updateAvailable"
    : installedHosts.length > 0;

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const normWs = currentWorkspaceCwd?.replace(/\/+$/, "");
    return items.filter((item) => {
      if (scope === "global" && item.location !== "global") return false;
      if (scope === "project") {
        if (item.location === "global" || !item.projectPath) return false;
        if (normWs) {
          const normProj = item.projectPath.replace(/\/+$/, "");
          if (normProj !== normWs && !normProj.startsWith(`${normWs}/`)) return false;
        }
      }
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.command.toLowerCase().includes(q) ||
        item.slug.toLowerCase().includes(q)
      );
    });
  }, [currentWorkspaceCwd, items, query, scope]);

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
    // Put current workspace & its sub-repos first, then remaining projects alphabetically.
    const normWs = currentWorkspaceCwd?.replace(/\/+$/, "");
    projectEntries.sort((a, b) => {
      const aInCur = normWs ? a.cwd === normWs || a.cwd.startsWith(`${normWs}/`) : false;
      const bInCur = normWs ? b.cwd === normWs || b.cwd.startsWith(`${normWs}/`) : false;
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
  }, [currentWorkspaceCwd, filteredItems, groupOrder]);

  const selected = useMemo(
    () => items.find((a) => a.id === selectedId) ?? filteredItems[0] ?? null,
    [filteredItems, items, selectedId],
  );

  // Load run history when selected automation changes.
  useEffect(() => {
    if (!selected) {
      setViewingRunId(null);
      return;
    }
    void useAutomations.getState().loadRuns(selected.id);
  }, [selected?.id]);

  const selectedRuns = selected ? runsByAutomation[selected.id] ?? (selected.lastRun ? [selected.lastRun] : []) : [];
  const activeViewingRun: AutomationRun | undefined = useMemo(() => {
    if (!selected) return undefined;
    const live = liveRuns[selected.id];
    if (viewingRunId) {
      return selectedRuns.find((r) => r.runId === viewingRunId) ?? live ?? selectedRuns[0];
    }
    return live ?? selectedRuns[0];
  }, [liveRuns, selected, selectedRuns, viewingRunId]);

  // Reset viewingRunId to follow latest when switching scripts or starting a new run.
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

  // Silent auto-follow scroll on new output (pauses when user scrolls up, resumes at bottom).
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
    const targetCwd = item.projectPath || currentWorkspaceCwd;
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
    focusMainComposerAtEnd();
  };

  const openDefinitionFile = (item: Automation) => {
    const activeId = useApp.getState().activeTabId;
    if (activeId && item.projectPath) {
      void useApp.getState().openFileInWorkbench(item.file, { tabId: activeId });
      useApp.getState().leaveTasks();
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
    if (groupItems.length < 2 || query.trim()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, select, a")) return;
    const sourceEl = cardRefs.current.get(item.id) ?? null;
    startListReorderDrag(event, {
      sourceId: item.id,
      sourceIndex: index,
      sourceElement: sourceEl,
      scrollContainer: leftListRef.current,
      getItems: (): ReorderDragItem[] =>
        groupItems
          .map((a) => {
            const el = cardRefs.current.get(a.id);
            return el ? { id: a.id, element: el } : null;
          })
          .filter((x): x is ReorderDragItem => x !== null),
      onDragStart: () => {},
      onPointerMove: () => {},
      onTargetIndexChange: () => {},
      onCommit: (targetIndex) => {
        const ids = groupItems.map((a) => a.id);
        const [moved] = ids.splice(index, 1);
        ids.splice(targetIndex, 0, moved);
        useAutomations.getState().setGroupOrder(groupKey, ids);
      },
      onEnd: () => {},
    });
  };

  const showSkillBanner = loaded && items.length > 0 && installedHosts.length === 0 && !skillBannerDismissed;

  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col overflow-hidden text-ink">
      {/* Top Header Bar */}
      <header
        data-tauri-drag-region
        className="flex min-h-[50px] shrink-0 flex-wrap items-center gap-2.5 border-b border-line/70 px-4 py-2"
      >
        <button
          type="button"
          onClick={() => useApp.getState().leaveTasks()}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <IconArrowLeft size={15} />
          <span>{msg("返回")}</span>
        </button>
        <i className="h-4 w-px bg-line" aria-hidden="true" />
        <h1 className="text-[15px] font-semibold text-ink">{msg("自动化")}</h1>

        {/* Scope Segmented Switch */}
        <div className="ml-2 inline-flex items-center rounded-xl bg-surface p-0.5 border border-line/60">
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
              onClick={() => setScope(tab.id)}
              className={`rounded-[9px] px-2.5 py-1 text-ui-xs font-medium transition-colors ${
                scope === tab.id
                  ? "bg-canvas text-ink shadow-xs"
                  : "text-muted hover:text-ink"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-2">
          {/* Search Input */}
          <div className="flex h-8 w-48 items-center gap-1.5 rounded-lg border border-line-default bg-canvas px-2.5 focus-within:border-line-strong">
            <IconSearch size={13.5} className="shrink-0 text-muted" />
            <input
              type="text"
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
                className="text-muted transition-colors hover:text-ink"
              >
                <IconX size={12} />
              </button>
            )}
          </div>

          {/* Primary Create Dropdown */}
          <div ref={createMenuRef} className="relative">
            <button
              type="button"
              aria-expanded={createMenuOpen}
              onClick={() => setCreateMenuOpen((v) => !v)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90"
            >
              <IconPlus size={13.5} />
              <span>{msg("新建")}</span>
              <IconChevronDown size={12} />
            </button>
            {createMenuOpen && (
              <div className="popover-panel absolute right-0 top-[calc(100%+6px)] z-30 w-60 rounded-xl p-1.5 shadow-xl">
                <button
                  type="button"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setEditSeed({ mode: "create", defaultProjectPath: currentWorkspaceCwd });
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-ui-sm text-ink transition-colors hover:bg-hover"
                >
                  <IconPencil size={14} className="text-muted" />
                  <span>{msg("手动创建")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void startAiCreateFlow()}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-ui-sm text-ink transition-colors hover:bg-hover"
                >
                  <IconSparkles size={14} className="text-blue" />
                  <span>{msg("让 AI 创建")}</span>
                </button>
                <div className="my-1 border-t border-line/70" />
                <button
                  type="button"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    setPendingAiCreateAfterInstall(false);
                    setSkillModalHost("open");
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <span className="truncate">
                    {installedHosts.length > 0
                      ? msg("AI 技能：已安装到 {hosts}", {
                          hosts: installedHosts.map((h) => h.label).join(", "),
                        })
                      : msg("AI 技能：未安装（点击配置）")}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* First-Time Empty State */}
      {loaded && items.length === 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-10">
          <div className="mx-auto flex max-w-2xl flex-col items-center text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-blue-soft/60 text-blue">
              <IconAutomation size={22} />
            </div>
            <h2 className="text-[16px] font-semibold text-ink">{msg("还没有自动化脚本")}</h2>
            <p className="mt-1.5 max-w-md text-ui-sm text-muted">
              {msg("把打包、发布、检查这类重复操作存成脚本，以后点一下就能运行。")}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => setEditSeed({ mode: "create", defaultProjectPath: currentWorkspaceCwd })}
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90"
              >
                <IconPlus size={14} />
                {msg("手动创建")}
              </button>
              <button
                type="button"
                onClick={() => void startAiCreateFlow()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-line-default bg-surface-2 px-4 py-2 text-ui-sm font-medium text-ink transition-colors hover:bg-hover"
              >
                <IconSparkles size={14} className="text-blue" />
                {msg("让 AI 创建")}
              </button>
            </div>
            <div className="mt-8 w-full text-left">
              <AutomationSkillCard />
            </div>
          </div>
        </div>
      ) : (
        /* Split Master-Detail Body */
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Left Script List */}
          <aside
            ref={leftListRef}
            className="flex w-[320px] shrink-0 flex-col overflow-y-auto border-r border-line/70 px-3 py-3 @max-[720px]:w-full @max-[720px]:border-r-0"
          >
            {showSkillBanner && (
              <div className="mb-3 flex items-center gap-2 rounded-xl border border-blue/25 bg-blue-soft/35 px-3 py-2 text-ui-xs">
                <IconSparkles size={14} className="shrink-0 text-blue" />
                <span className="min-w-0 flex-1 text-ink">{msg("让 AI 帮你创建脚本")}</span>
                <button
                  type="button"
                  onClick={() => {
                    setPendingAiCreateAfterInstall(false);
                    setSkillModalHost("open");
                  }}
                  className="shrink-0 font-medium text-blue hover:underline"
                >
                  {msg("安装技能")}
                </button>
                <button
                  type="button"
                  onClick={() => useAutomations.getState().dismissSkillBanner()}
                  aria-label={msg("关闭提示")}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconX size={12} />
                </button>
              </div>
            )}

            {groups.length === 0 ? (
              <div className="py-12 text-center text-ui-sm text-muted">
                {msg("没有匹配的自动化脚本")}
              </div>
            ) : (
              <div className="space-y-4">
                {groups.map((group) => (
                  <section key={group.key} className="space-y-1.5">
                    <div className="flex items-baseline gap-1.5 px-1.5 text-ui-xs font-medium text-muted">
                      <span className="truncate">{group.title}</span>
                      {group.subtitle && (
                        <span className="truncate text-[11px] text-subtle">{group.subtitle}</span>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      {group.items.map((item, idx) => {
                        const isSelected = selected?.id === item.id;
                        const live = liveRuns[item.id];
                        const last = live ?? item.lastRun;
                        const highlighted = Boolean(highlightedIds[item.id]);
                        return (
                          <div
                            key={item.id}
                            ref={(el) => {
                              if (el) cardRefs.current.set(item.id, el);
                              else cardRefs.current.delete(item.id);
                            }}
                            onMouseDown={(e) => startCardDrag(e, group.key, group.items, item, idx)}
                            onClick={() => {
                              useAutomations.getState().select(item.id);
                              setMobileDetailOpen(true);
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setCardMenu({ item, x: e.clientX, y: e.clientY });
                            }}
                            className={`group/card relative cursor-pointer rounded-xl border px-3 py-2.5 transition-all ${
                              highlighted
                                ? "border-blue/60 bg-blue-soft/25 ring-2 ring-blue/35"
                                : isSelected
                                  ? "border-line-strong bg-surface shadow-xs"
                                  : "border-transparent bg-surface/45 hover:border-line/70 hover:bg-hover/65"
                            }`}
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-ink">
                                {item.name}
                              </span>
                              {item.origin === "agent" && (
                                <span className="shrink-0 rounded bg-blue-soft px-1.5 py-0.2 text-[10px] font-semibold text-blue">
                                  AI
                                </span>
                              )}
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
                                <IconMoreHorizontal size={14} />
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
                                  <IconStop size={11.5} />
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
                                  className="shrink-0 rounded-md bg-warn-soft px-2 py-0.5 text-ui-xs font-medium text-warn transition-opacity hover:opacity-90"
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
                                  <IconPlay size={12.5} />
                                </button>
                              )}
                            </div>

                            <div className="mt-1 truncate font-mono text-code-sm text-muted">
                              {item.command || item.file}
                            </div>

                            <div className="mt-1.5 flex items-center gap-1.5 text-ui-xs">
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
                                <span className={`inline-flex items-center gap-1 text-muted`}>
                                  <span className={statusTone(last.status)}>
                                    {last.status === "succeeded" ? "✓" : last.status === "failed" ? "✕" : "•"}{" "}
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

          {/* Right Detail & Output Pane */}
          <section
            className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas @max-[720px]:absolute @max-[720px]:inset-0 @max-[720px]:z-20 ${
              mobileDetailOpen ? "" : "@max-[720px]:hidden"
            }`}
          >
            {!selected ? (
              <div className="flex flex-1 items-center justify-center text-ui-sm text-muted">
                {msg("从左侧选择一个自动化脚本查看详情")}
              </div>
            ) : (
              <>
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

                  {/* Trust Review Banner */}
                  {!selected.error && selected.trust !== "trusted" && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft/55 px-4 py-3">
                      <div className="flex items-start gap-2.5 text-ui-sm text-ink">
                        <IconAlertTriangle size={16} className="mt-0.5 shrink-0 text-warn" />
                        <div>
                          <div className="font-medium">
                            {selected.trust === "changed"
                              ? msg("脚本文件已在外部修改，运行前请重新确认命令")
                              : selected.origin === "agent"
                                ? msg("这个脚本由 AI 创建，运行前请确认命令")
                                : msg("这个脚本来自仓库或外部文件，运行前请确认命令")}
                          </div>
                          <div className="mt-0.5 text-ui-xs text-muted">{selected.file}</div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void useAutomations.getState().trust(selected.id)}
                          className="rounded-lg px-3 py-1.5 text-ui-xs font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {msg("信任")}
                        </button>
                        <button
                          type="button"
                          onClick={() => requestRun(selected, { trustFirst: true })}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90"
                        >
                          <IconPlay size={12} />
                          {msg("信任并运行")}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Error Banner for Malformed File */}
                  {selected.error && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3">
                      <div className="flex items-start gap-2.5 text-ui-sm text-danger">
                        <IconAlertCircle size={16} className="mt-0.5 shrink-0" />
                        <div>
                          <div className="font-medium">{msg("定义文件无法读取")}</div>
                          <div className="mt-0.5 text-ui-xs">{selected.error}</div>
                          <div className="mt-0.5 font-mono text-code-sm opacity-80">{selected.file}</div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => openDefinitionFile(selected)}
                        className="rounded-lg px-3 py-1.5 text-ui-xs font-medium text-ink transition-colors hover:bg-hover"
                      >
                        {msg("打开文件")}
                      </button>
                    </div>
                  )}

                  {/* Detail Header */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-[18px] font-semibold text-ink">{selected.name}</h2>
                        {selected.origin === "agent" && (
                          <span className="rounded bg-blue-soft px-1.5 py-0.5 text-[11px] font-semibold text-blue">
                            AI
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
                        {selected.timeoutMinutes && (
                          <span>· {msg("超时 {minutes} 分钟", { minutes: selected.timeoutMinutes })}</span>
                        )}
                      </div>
                      {selected.description && (
                        <p className="mt-2 text-ui-sm text-muted">{selected.description}</p>
                      )}
                    </div>

                    {liveRuns[selected.id] ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-soft px-3 py-1 text-ui-xs font-medium tabular-nums text-blue">
                        <span className="pulse-dot bg-blue" />
                        {msg("运行中")} {formatElapsed(now - liveRuns[selected.id].startedAt)}
                      </span>
                    ) : selected.lastRun ? (
                      <span
                        className={`inline-flex items-center gap-1.5 text-ui-xs font-medium ${statusTone(
                          selected.lastRun.status,
                        )}`}
                      >
                        {selected.lastRun.status === "succeeded" ? (
                          <IconCheckCircle size={14} />
                        ) : selected.lastRun.status === "failed" ||
                          selected.lastRun.status === "timeout" ? (
                          <IconAlertCircle size={14} />
                        ) : null}
                        {statusText(selected.lastRun.status)}
                        {selected.lastRun.endedAt && (
                          <span className="tabular-nums text-muted">
                            · {formatDurationShort(selected.lastRun.startedAt, selected.lastRun.endedAt)}
                          </span>
                        )}
                      </span>
                    ) : null}
                  </div>

                  {/* Parameters Section */}
                  {selected.params.length > 0 && (
                    <div className="rounded-xl border border-line/80 bg-surface/55 p-3.5">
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
                              <label className="text-ui-sm text-ink">
                                {param.label}
                                {param.required && param.type !== "boolean" && (
                                  <span className="ml-1 text-danger">*</span>
                                )}
                                <span className="ml-2 font-mono text-code-sm text-subtle">
                                  $HELM_PARAM_{param.key}
                                </span>
                              </label>
                              {param.type === "boolean" ? (
                                <input
                                  type="checkbox"
                                  checked={val === "1"}
                                  onChange={(e) =>
                                    useAutomations
                                      .getState()
                                      .setParamValue(
                                        selected.id,
                                        param.key,
                                        e.target.checked ? "1" : "",
                                      )
                                  }
                                  className="h-4 w-4 accent-blue"
                                />
                              ) : param.type === "select" ? (
                                <select
                                  value={val}
                                  onChange={(e) =>
                                    useAutomations
                                      .getState()
                                      .setParamValue(selected.id, param.key, e.target.value)
                                  }
                                  className="min-w-40 rounded-lg border border-line-default bg-canvas px-2.5 py-1 text-ui-sm text-ink outline-none"
                                >
                                  {param.required && <option value="">{msg("请选择…")}</option>}
                                  {(param.options ?? []).map((opt) => (
                                    <option key={opt} value={opt}>
                                      {opt}
                                    </option>
                                  ))}
                                </select>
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
                                  className="w-56 rounded-lg border border-line-default bg-canvas px-2.5 py-1 text-ui-sm text-ink outline-none focus:border-line-strong"
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Command Preview Section */}
                  {selected.command && (
                    <div className="rounded-xl border border-line/80 bg-code-block p-3">
                      <div className="mb-1.5 flex items-center justify-between gap-2 text-ui-xs text-muted">
                        <span className="truncate font-mono">
                          {msg("工作目录")}：{selected.cwd || "."}
                          {selected.projectPath ? ` (${selected.projectPath})` : ""}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void writeClipboardText(selected.command);
                            setCopiedCmd(true);
                            setTimeout(() => setCopiedCmd(false), 1500);
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {copiedCmd ? <IconCheck size={12.5} className="text-ok" /> : <IconCopy size={12.5} />}
                          <span>{copiedCmd ? msg("已复制") : msg("复制命令")}</span>
                        </button>
                      </div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-code leading-[1.55] text-ink select-text">
                        $ {selected.command}
                      </pre>
                    </div>
                  )}

                  {/* Output Section */}
                  <div className="flex flex-col rounded-xl border border-line/80 bg-code-block">
                    <div className="flex items-center justify-between border-b border-line/60 px-3.5 py-2 text-ui-xs text-muted">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{msg("输出")}</span>
                        {activeViewingRun && (
                          <span>
                            · {relativeTime(activeViewingRun.startedAt)}
                            {activeViewingRun.exitCode !== undefined &&
                              ` · exit ${activeViewingRun.exitCode}`}
                          </span>
                        )}
                        {outputTruncated && (
                          <span className="text-subtle">{msg("（已截断开头，保留最近 2 MB）")}</span>
                        )}
                      </div>
                      {outputText && (
                        <button
                          type="button"
                          onClick={() => {
                            void writeClipboardText(stripAnsi(outputText));
                            setCopiedOut(true);
                            setTimeout(() => setCopiedOut(false), 1500);
                          }}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                        >
                          {copiedOut ? <IconCheck size={12.5} className="text-ok" /> : <IconCopy size={12.5} />}
                          <span>{copiedOut ? msg("已复制") : msg("复制")}</span>
                        </button>
                      )}
                    </div>
                    <div
                      ref={outputScrollRef}
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        outputPinnedRef.current =
                          el.scrollHeight - el.scrollTop - el.clientHeight < 32;
                      }}
                      className="max-h-80 min-h-36 overflow-y-auto p-3.5 font-mono text-code leading-[1.55] text-ink select-text whitespace-pre-wrap break-words"
                    >
                      <AnsiOutputView text={outputText} />
                    </div>
                  </div>

                  {/* Artifacts Section */}
                  {selected.resolvedArtifacts.some((a) => a.exists) &&
                    (selected.lastRun?.status === "succeeded" || !selected.lastRun) && (
                      <div className="rounded-xl border border-line/80 bg-surface/55 p-3.5">
                        <div className="mb-2 text-ui-xs font-medium text-muted">{msg("产物")}</div>
                        <div className="space-y-1.5">
                          {selected.resolvedArtifacts
                            .filter((art) => art.exists)
                            .map((art) => (
                              <div
                                key={art.raw}
                                className="flex items-center justify-between gap-3 text-ui-sm"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <IconFolder size={14} className="shrink-0 text-muted" />
                                  <span className="truncate font-mono text-code text-ink">
                                    {art.raw.split("/").filter(Boolean).pop() || art.raw}
                                  </span>
                                  <span className="truncate text-ui-xs text-subtle">{art.raw}</span>
                                </div>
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
                                  className="shrink-0 rounded-lg px-2.5 py-1 text-ui-xs font-medium text-blue transition-colors hover:bg-hover"
                                >
                                  {msg("在 Finder 中显示")}
                                </button>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                  {/* Run History (last 20 runs) */}
                  {selectedRuns.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-ui-xs font-medium text-muted">{msg("运行记录")}</div>
                      <div className="divide-y divide-line/60 rounded-xl border border-line/80 bg-surface/40">
                        {selectedRuns.map((run) => {
                          const isViewing = activeViewingRun?.runId === run.runId;
                          const failed = run.status === "failed" || run.status === "timeout";
                          return (
                            <div
                              key={run.runId}
                              onClick={() => setViewingRunId(run.runId)}
                              className={`flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-ui-xs transition-colors hover:bg-hover/65 ${
                                isViewing ? "bg-hover/80" : ""
                              }`}
                            >
                              <div className="flex items-center gap-2.5">
                                <span className={`font-medium ${statusTone(run.status)}`}>
                                  {run.status === "succeeded"
                                    ? "✓"
                                    : run.status === "failed"
                                      ? "✕"
                                      : "•"}{" "}
                                  {statusText(run.status)}
                                </span>
                                <span className="text-muted">{relativeTime(run.startedAt)}</span>
                                {run.endedAt && (
                                  <span className="tabular-nums text-subtle">
                                    {formatDurationShort(run.startedAt, run.endedAt)}
                                  </span>
                                )}
                              </div>
                              {failed && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleAskAiToFix(selected, run);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium text-blue transition-colors hover:bg-blue-soft/60"
                                >
                                  <IconSparkles size={12} />
                                  {msg("交给 AI 修复")}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Bottom Action Footer */}
                <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line/70 px-6 py-3">
                  <button
                    type="button"
                    onClick={() => setEditSeed({ mode: "edit", source: selected })}
                    className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPencil size={13.5} />
                    {msg("编辑")}
                  </button>
                  <button
                    type="button"
                    aria-label={msg("更多操作")}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setCardMenu({
                        item: selected,
                        x: Math.max(12, rect.right - 180),
                        y: Math.max(12, rect.top - 150),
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
                      className="inline-flex items-center gap-1.5 rounded-lg bg-danger px-4 py-1.5 text-ui-sm font-medium text-white transition-opacity hover:opacity-90"
                    >
                      <IconStop size={13} />
                      {msg("停止")}
                    </button>
                  ) : !selected.error && selected.trust !== "trusted" ? (
                    <button
                      type="button"
                      onClick={() => requestRun(selected, { trustFirst: true })}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90"
                    >
                      <IconPlay size={13} />
                      {msg("信任并运行")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(selected.error)}
                      onClick={() => requestRun(selected)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
                    >
                      <IconPlay size={13} />
                      {msg("运行")}
                    </button>
                  )}
                </footer>
              </>
            )}
          </section>
        </div>
      )}

      {/* Card Context / More Menu */}
      {cardMenu && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          style={{
            left: Math.min(cardMenu.x, window.innerWidth - 200),
            top: Math.min(cardMenu.y, window.innerHeight - 170),
          }}
          className="popover-panel fixed z-50 w-48 rounded-xl p-1.5 shadow-xl"
        >
          <button
            type="button"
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
          <button
            type="button"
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
          <div className="my-1 border-t border-line/70" />
          <button
            type="button"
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
        </div>
      )}

      {/* Run Confirmation / Missing Required Parameter Modal */}
      {runPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setRunPrompt(null);
          }}
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 backdrop-blur-[1.5px]"
        >
          <div className="popover-panel w-[min(440px,92vw)] space-y-3.5 rounded-2xl p-5 shadow-2xl">
            <h3 className="text-[15px] font-semibold text-ink">
              {runPrompt.item.confirm
                ? msg("确认运行「{name}」？", { name: runPrompt.item.name })
                : msg("补充必填参数")}
            </h3>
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
                        <input
                          type="checkbox"
                          checked={val === "1"}
                          onChange={(e) =>
                            useAutomations
                              .getState()
                              .setParamValue(
                                runPrompt.item.id,
                                param.key,
                                e.target.checked ? "1" : "",
                              )
                          }
                        />
                      ) : param.type === "select" ? (
                        <select
                          value={val}
                          onChange={(e) =>
                            useAutomations
                              .getState()
                              .setParamValue(runPrompt.item.id, param.key, e.target.value)
                          }
                          className="min-w-40 rounded-lg border border-line-default bg-canvas px-2.5 py-1 text-ui-sm text-ink outline-none"
                        >
                          {param.required && <option value="">{msg("请选择…")}</option>}
                          {(param.options ?? []).map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          autoFocus={param.required && !val}
                          value={val}
                          onChange={(e) =>
                            useAutomations
                              .getState()
                              .setParamValue(runPrompt.item.id, param.key, e.target.value)
                          }
                          className="w-52 rounded-lg border border-line-default bg-canvas px-2.5 py-1 text-ui-sm text-ink outline-none focus:border-line-strong"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {runPrompt.item.confirm && (
              <pre className="max-h-36 overflow-auto rounded-xl bg-code-block p-3 font-mono text-code-sm text-ink">
                $ {runPrompt.item.command}
              </pre>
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
                <IconPlay size={12.5} />
                {msg("运行")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDeleteTarget(null);
          }}
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 backdrop-blur-[1.5px]"
        >
          <div className="popover-panel w-[min(400px,92vw)] space-y-3 rounded-2xl p-5 shadow-2xl">
            <h3 className="text-[15px] font-semibold text-ink">
              {msg("删除「{name}」？", { name: deleteTarget.name })}
            </h3>
            <p className="text-ui-sm text-muted">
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
        </div>
      )}

      {/* Skill Installer Modal */}
      {skillModalHost !== null && (
        <div
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setSkillModalHost(null);
              setPendingAiCreateAfterInstall(false);
            }
          }}
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 backdrop-blur-[1.5px]"
        >
          <div className="popover-panel flex max-h-[86vh] w-[min(600px,94vw)] flex-col overflow-hidden rounded-2xl shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h3 className="text-[15px] font-semibold text-ink">{msg("安装 AI 自动化技能")}</h3>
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
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {pendingAiCreateAfterInstall && (
                <div className="mb-3 rounded-xl bg-blue-soft/45 px-3.5 py-2.5 text-ui-xs text-ink">
                  {msg("请先为当前默认对话环境安装 Helm Automation 技能，安装后即可在对话里让 AI 自动创建脚本。")}
                </div>
              )}
              <AutomationSkillCard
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
                  <IconSparkles size={13.5} />
                  {msg("继续创建对话")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Create / Edit Slide-Over Drawer */}
      {editSeed && <AutomationEditDrawer seed={editSeed} onClose={() => setEditSeed(null)} />}
    </div>
  );
}
