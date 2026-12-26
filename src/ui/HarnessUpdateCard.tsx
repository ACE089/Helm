import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  bridge,
  type HarnessUpdateCheck,
} from "../bridge";
import { useApp } from "../app-store";
import { isPluginId, type BuiltinHarnessId, type HarnessId } from "../harness";
import { msg } from "../locale";
import {
  HarnessIcon,
  IconArrowLeft,
  IconCheck,
  IconChevronRight,
  IconX,
} from "./Icons";
import { isImeComposing } from "./ime";

export const HARNESS_UPDATE_ORDER: readonly BuiltinHarnessId[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
  "opencode",
  "kimi",
];

const POPOVER_GAP = 10;
const POPOVER_VIEWPORT_PADDING = 12;

export function orderedHarnessUpdateIds(
  updates: Partial<Record<HarnessId, HarnessUpdateCheck>>,
  updating: Partial<Record<HarnessId, boolean>> = {},
  completedSet: ReadonlySet<HarnessId> = new Set(),
): HarnessId[] {
  const builtinSet = new Set<string>(HARNESS_UPDATE_ORDER);
  const pluginIds = new Set<HarnessId>();
  for (const key of [
    ...Object.keys(updates),
    ...Object.keys(updating),
    ...completedSet,
  ] as HarnessId[]) {
    if (!builtinSet.has(key) && isPluginId(key)) {
      pluginIds.add(key);
    }
  }
  const sortedPlugins = [...pluginIds].sort((a, b) => {
    const nameA = updates[a]?.name ?? a;
    const nameB = updates[b]?.name ?? b;
    return nameA.localeCompare(nameB) || a.localeCompare(b);
  });
  return [...HARNESS_UPDATE_ORDER, ...sortedPlugins];
}

export function visibleHarnessUpdates(
  updates: Partial<Record<HarnessId, HarnessUpdateCheck>>,
  dismissed: Partial<Record<HarnessId, string>>,
  updating: Partial<Record<HarnessId, boolean>>,
  sessionCompletedIds: ReadonlySet<HarnessId> | readonly HarnessId[] = new Set(),
): HarnessUpdateCheck[] {
  const completedSet =
    sessionCompletedIds instanceof Set ? sessionCompletedIds : new Set(sessionCompletedIds);
  const result: HarnessUpdateCheck[] = [];
  for (const id of orderedHarnessUpdateIds(updates, updating, completedSet)) {
    const item = updates[id];
    if (!item) continue;
    const hasPendingUpdate =
      item.installed &&
      item.updateAvailable &&
      Boolean(item.latestVersion) &&
      dismissed[id] !== item.latestVersion;
    if (hasPendingUpdate || updating[id] === true || completedSet.has(id)) {
      result.push(item);
    }
  }
  return result;
}

export function computePopoverPosition(
  anchorRect: { right: number; bottom: number },
  viewportWidth: number,
  viewportHeight: number,
  popoverWidth = 396,
  popoverMaxHeight = 460,
): { left: number; bottom: number } {
  const effectiveWidth = Math.min(
    popoverWidth,
    Math.max(0, viewportWidth - POPOVER_VIEWPORT_PADDING * 2),
  );
  const maxLeft = Math.max(
    POPOVER_VIEWPORT_PADDING,
    viewportWidth - effectiveWidth - POPOVER_VIEWPORT_PADDING,
  );
  const left = Math.round(
    Math.min(Math.max(POPOVER_VIEWPORT_PADDING, anchorRect.right + POPOVER_GAP), maxLeft),
  );

  const effectiveHeight = Math.min(
    popoverMaxHeight,
    Math.max(0, viewportHeight - POPOVER_VIEWPORT_PADDING * 2),
  );
  const maxBottom = Math.max(
    POPOVER_VIEWPORT_PADDING,
    viewportHeight - effectiveHeight - POPOVER_VIEWPORT_PADDING,
  );
  const preferredBottom = viewportHeight - anchorRect.bottom;
  const bottom = Math.round(
    Math.min(Math.max(POPOVER_VIEWPORT_PADDING, preferredBottom), maxBottom),
  );

  return { left, bottom };
}

type ChangelogBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; items: { indent: boolean; text: string }[] }
  | { kind: "code"; text: string }
  | { kind: "hr" }
  | { kind: "paragraph"; text: string };

const HEADING_RE = /^(#{1,6})\s+(\S.*)$/;
const LIST_RE = /^(\s*)(?:[-*•·]|\d+[.)])\s+(\S.*)$/;
const HR_RE = /^(?:---|\*\*\*|___)\s*$/;

export function parseChangelogBlocks(notes: string): ChangelogBlock[] {
  const lines = notes.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ChangelogBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", text: codeLines.join("\n") });
      continue;
    }

    if (HR_RE.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1].length,
        text: headingMatch[2].replace(/\s+#+\s*$/, "").trim(),
      });
      i += 1;
      continue;
    }

    const listMatch = LIST_RE.exec(raw);
    if (listMatch) {
      const items: { indent: boolean; text: string }[] = [];
      while (i < lines.length) {
        const match = LIST_RE.exec(lines[i]);
        if (!match) break;
        items.push({
          indent: match[1].length >= 2,
          text: match[2].trim(),
        });
        i += 1;
      }
      blocks.push({ kind: "list", items });
      continue;
    }

    const paragraphLines: string[] = [];
    while (i < lines.length) {
      const line = lines[i];
      const lineTrimmed = line.trim();
      if (
        !lineTrimmed ||
        lineTrimmed.startsWith("```") ||
        HEADING_RE.test(lineTrimmed) ||
        LIST_RE.test(line) ||
        HR_RE.test(lineTrimmed)
      ) {
        break;
      }
      paragraphLines.push(lineTrimmed);
      i += 1;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paragraphLines.join(" ") });
    } else {
      i += 1;
    }
  }

  return blocks;
}

function renderInlineChangelog(
  text: string,
  onOpenUrl: (url: string) => void,
): ReactNode[] {
  const tokenPattern = /(`[^`]+`|\*\*(?:(?!\*\*).)+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"')]+)/g;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;

  for (const match of text.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      nodes.push(text.slice(lastIndex, index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="rounded-[4px] bg-hover px-1 py-0.5 font-mono text-[11.5px] text-ink"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold text-ink">
          {renderInlineChangelog(token.slice(2, -2), onOpenUrl)}
        </strong>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
      if (linkMatch) {
        const [, label, url] = linkMatch;
        nodes.push(
          <button
            key={key++}
            type="button"
            onClick={() => onOpenUrl(url)}
            className="inline text-left text-blue underline underline-offset-2 transition-opacity hover:opacity-80"
          >
            {label}
          </button>,
        );
      } else {
        nodes.push(token);
      }
    } else {
      const cleaned = token.replace(/[.,;:!?]+$/, "");
      const trailing = token.slice(cleaned.length);
      nodes.push(
        <button
          key={key++}
          type="button"
          onClick={() => onOpenUrl(cleaned)}
          className="inline break-all text-left text-blue underline underline-offset-2 transition-opacity hover:opacity-80"
        >
          {cleaned}
        </button>,
      );
      if (trailing) nodes.push(trailing);
    }
    lastIndex = index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function ChangelogNotesBody({
  notes,
  onOpenUrl,
}: {
  notes: string;
  onOpenUrl: (url: string) => void;
}) {
  const blocks = useMemo(() => parseChangelogBlocks(notes), [notes]);
  return (
    <div className="space-y-2.5 text-[12.5px] leading-[1.6] text-ink/90">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          const sizeClass =
            block.level <= 2
              ? "text-[13px] font-semibold text-ink"
              : "text-[12.5px] font-semibold text-ink";
          return (
            <h4 key={index} className={`${sizeClass} pt-1 first:pt-0`}>
              {renderInlineChangelog(block.text, onOpenUrl)}
            </h4>
          );
        }
        if (block.kind === "code") {
          return (
            <pre
              key={index}
              className="overflow-x-auto rounded-[8px] bg-code-block px-3 py-2 font-mono text-[11.5px] leading-[1.5] text-ink"
            >
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.kind === "hr") {
          return <hr key={index} className="border-line" />;
        }
        if (block.kind === "list") {
          return (
            <ul key={index} className="space-y-1.5">
              {block.items.map((item, itemIdx) => (
                <li
                  key={itemIdx}
                  className={`flex items-start gap-2 ${item.indent ? "pl-4" : ""}`}
                >
                  <span
                    aria-hidden="true"
                    className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-muted"
                  />
                  <span className="min-w-0 flex-1 break-words">
                    {renderInlineChangelog(item.text, onOpenUrl)}
                  </span>
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={index} className="break-words">
            {renderInlineChangelog(block.text, onOpenUrl)}
          </p>
        );
      })}
    </div>
  );
}

function formatVersionBadge(version: string): string {
  return version.startsWith("v") || version.startsWith("V") ? version : `v${version}`;
}

export function HarnessUpdateCard() {
  const harnessUpdates = useApp((state) => state.harnessUpdates);
  const harnessUpdating = useApp((state) => state.harnessUpdating);
  const harnessUpdateProgress = useApp((state) => state.harnessUpdateProgress);
  const harnessUpdateResults = useApp((state) => state.harnessUpdateResults);
  const harnessChangelogs = useApp((state) => state.harnessChangelogs);
  const dismissedUpdates = useApp((state) => state.dismissedUpdates);
  const settingsOpen = useApp((state) => state.settingsOpen);
  const {
    runHarnessUpdate,
    runAllHarnessUpdates,
    loadHarnessChangelog,
    dismissHarnessUpdates,
    showToast,
  } = useApp.getState();

  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"list" | "changelog">("list");
  const [selectedChangelogId, setSelectedChangelogId] = useState<HarnessId | null>(null);
  const [sessionCompletedIds, setSessionCompletedIds] = useState<Set<HarnessId>>(
    () => new Set(),
  );
  const [popoverPos, setPopoverPos] = useState<{ left: number; bottom: number } | null>(null);

  const cardRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const visibleItems = useMemo(
    () =>
      visibleHarnessUpdates(
        harnessUpdates,
        dismissedUpdates,
        harnessUpdating,
        sessionCompletedIds,
      ),
    [harnessUpdates, dismissedUpdates, harnessUpdating, sessionCompletedIds],
  );

  const pendingItems = useMemo(
    () =>
      visibleItems.filter(
        (item) =>
          item.installed &&
          item.updateAvailable &&
          Boolean(item.latestVersion) &&
          dismissedUpdates[item.id] !== item.latestVersion &&
          !sessionCompletedIds.has(item.id),
      ),
    [visibleItems, dismissedUpdates, sessionCompletedIds],
  );

  const pendingIds = useMemo(() => pendingItems.map((item) => item.id), [pendingItems]);
  const updatablePendingIds = useMemo(
    () => pendingItems.filter((item) => item.canUpdate !== false).map((item) => item.id),
    [pendingItems],
  );
  const pendingCount = pendingItems.length;
  const allOrderedIds = useMemo(
    () => orderedHarnessUpdateIds(harnessUpdates, harnessUpdating, sessionCompletedIds),
    [harnessUpdates, harnessUpdating, sessionCompletedIds],
  );
  const anyUpdating = useMemo(
    () => allOrderedIds.some((id) => harnessUpdating[id] === true),
    [allOrderedIds, harnessUpdating],
  );

  const activeProgressDetail = useMemo(() => {
    for (const id of allOrderedIds) {
      if (harnessUpdating[id] && harnessUpdateProgress[id]) {
        return harnessUpdateProgress[id];
      }
    }
    return null;
  }, [allOrderedIds, harnessUpdating, harnessUpdateProgress]);

  const noTimeoutItem = useMemo(
    () =>
      visibleItems.find(
        (item) =>
          !harnessUpdating[item.id] &&
          harnessUpdateResults[item.id]?.success === false &&
          harnessUpdateResults[item.id]?.canRetryWithoutTimeout === true,
      ) ?? null,
    [visibleItems, harnessUpdating, harnessUpdateResults],
  );

  const fallbackItem = useMemo(
    () =>
      visibleItems.find(
        (item) =>
          !harnessUpdating[item.id] &&
          harnessUpdateResults[item.id]?.success === false &&
          harnessUpdateResults[item.id]?.canFallbackDirect === true,
      ) ?? null,
    [visibleItems, harnessUpdating, harnessUpdateResults],
  );

  const failedItem = useMemo(
    () =>
      visibleItems.find(
        (item) =>
          !harnessUpdating[item.id] &&
          harnessUpdateResults[item.id]?.success === false,
      ) ?? null,
    [visibleItems, harnessUpdating, harnessUpdateResults],
  );

  const closePopover = useCallback(() => {
    setOpen(false);
    setViewMode("list");
    setSessionCompletedIds(new Set());
  }, []);

  // Track updates that succeed while the popover is open so rows stay visible showing "已更新".
  const prevUpdatingRef = useRef<Partial<Record<HarnessId, boolean>>>({});
  useEffect(() => {
    const prev = prevUpdatingRef.current;
    prevUpdatingRef.current = harnessUpdating;
    if (!open) return;
    const finished: HarnessId[] = [];
    for (const id of allOrderedIds) {
      if (prev[id] && !harnessUpdating[id] && harnessUpdateResults[id]?.success) {
        finished.push(id);
      }
    }
    if (finished.length > 0) {
      setSessionCompletedIds((current) => {
        const next = new Set(current);
        for (const id of finished) next.add(id);
        return next;
      });
    }
  }, [open, allOrderedIds, harnessUpdating, harnessUpdateResults]);

  useEffect(() => {
    if (settingsOpen && open) {
      closePopover();
    }
  }, [settingsOpen, open, closePopover]);

  useEffect(() => {
    if (open && visibleItems.length === 0 && !anyUpdating) {
      closePopover();
    }
  }, [open, visibleItems.length, anyUpdating, closePopover]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverPos(null);
      return;
    }
    const updatePosition = () => {
      const rect = cardRef.current?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setPopoverPos(null);
        return;
      }
      setPopoverPos(
        computePopoverPosition(rect, window.innerWidth, window.innerHeight),
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    if (observer && cardRef.current) {
      observer.observe(cardRef.current);
    }
    return () => {
      window.removeEventListener("resize", updatePosition);
      observer?.disconnect();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!cardRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        closePopover();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closePopover();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, closePopover]);

  useEffect(() => {
    if (!open || viewMode !== "changelog") return;
    if (visibleItems.length > 0 && (!selectedChangelogId || !visibleItems.some((item) => item.id === selectedChangelogId))) {
      setSelectedChangelogId(visibleItems[0].id);
    }
    for (const item of visibleItems) {
      void loadHarnessChangelog(item.id, item.latestVersion ?? null);
    }
  }, [open, viewMode, visibleItems, selectedChangelogId, loadHarnessChangelog]);

  if (visibleItems.length === 0 && !open && !anyUpdating) {
    return null;
  }

  const togglePopover = () => {
    if (open) {
      closePopover();
    } else {
      setViewMode("list");
      setOpen(true);
    }
  };

  const handleDismiss = () => {
    if (anyUpdating) return;
    dismissHarnessUpdates(pendingIds);
    closePopover();
  };

  const handleUpdateOne = async (
    id: HarnessId,
    options?: { bypassGuard?: boolean; noTimeout?: boolean },
  ) => {
    const result = await runHarnessUpdate(id, options);
    if (result.success && openRef.current) {
      setSessionCompletedIds((current) => {
        if (current.has(id)) return current;
        const next = new Set(current);
        next.add(id);
        return next;
      });
    }
  };

  const handleUpdateAll = async () => {
    const targets = [...updatablePendingIds];
    if (targets.length === 0) return;
    await runAllHarnessUpdates(targets);
    if (openRef.current) {
      const results = useApp.getState().harnessUpdateResults;
      const completed = targets.filter((id) => results[id]?.success);
      if (completed.length > 0) {
        setSessionCompletedIds((current) => {
          const next = new Set(current);
          for (const id of completed) next.add(id);
          return next;
        });
      }
    }
  };

  const openReleaseUrl = (url: string) => {
    if (!url) return;
    void bridge
      .openExternal(url)
      .catch((err: { message?: string }) => showToast(err?.message ?? String(err), "warn"));
  };

  const openChangelog = () => {
    setSelectedChangelogId(visibleItems[0]?.id ?? null);
    setViewMode("changelog");
  };

  const titleText = anyUpdating
    ? msg("正在更新…")
    : failedItem
      ? msg("{name} 更新失败", { name: failedItem.name })
      : pendingCount === 0
        ? msg("已全部更新")
        : pendingCount === 1
          ? msg("1 个更新")
          : msg("{count} 个更新", { count: pendingCount });
  const subtitleText = anyUpdating
    ? (activeProgressDetail ?? visibleItems.map((item) => item.name).join(", "))
    : failedItem
      ? (harnessUpdateResults[failedItem.id]?.message || msg("更新失败，点击查看详情"))
      : visibleItems.map((item) => item.name).join(", ");
  const iconItems = visibleItems.slice(0, 3);

  const activeChangelogItem =
    visibleItems.find((item) => item.id === selectedChangelogId) ?? visibleItems[0] ?? null;
  const changelogEntry = activeChangelogItem
    ? harnessChangelogs[activeChangelogItem.id]
    : undefined;
  const changelogData = changelogEntry?.data;
  const releaseUrl = changelogData?.releaseUrl || activeChangelogItem?.releaseUrl || "";
  const changelogVersion =
    changelogData?.version ??
    activeChangelogItem?.latestVersion ??
    activeChangelogItem?.currentVersion ??
    null;

  const popoverPanel =
    open && popoverPos ? (
      <div
        ref={popoverRef}
        role="dialog"
        aria-label={msg("运行环境更新")}
        style={{
          left: `${popoverPos.left}px`,
          bottom: `${popoverPos.bottom}px`,
          maxHeight: "min(460px, calc(100vh - 24px))",
        }}
        className="popover-panel fixed z-40 flex w-[396px] max-w-[calc(100vw-24px)] flex-col overflow-hidden border border-line/80"
      >
        {/* Popover Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-3">
          {viewMode === "list" ? (
            <>
              <span className="text-[14px] font-semibold text-ink">{msg("更新")}</span>
              <button
                type="button"
                disabled={visibleItems.length === 0}
                onClick={openChangelog}
                className="rounded-[6px] px-1.5 py-0.5 text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
              >
                {msg("更新内容")}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className="-ml-1.5 inline-flex items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 text-[13.5px] font-semibold text-ink transition-colors hover:bg-hover"
            >
              <IconArrowLeft size={14} className="text-muted" />
              <span>{msg("更新内容")}</span>
            </button>
          )}
        </div>

        {viewMode === "list" ? (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {visibleItems.map((item) => {
                const isUpdating = harnessUpdating[item.id] === true;
                const result = harnessUpdateResults[item.id];
                const isCompleted =
                  sessionCompletedIds.has(item.id) && result?.success !== false;
                const fromVersion = isCompleted
                  ? (result?.previousVersion ?? item.currentVersion ?? "?")
                  : (item.currentVersion ?? "?");
                const toVersion = isCompleted
                  ? (result?.newVersion ?? item.latestVersion ?? "?")
                  : (item.latestVersion ?? "?");
                const failed = Boolean(result && !result.success);

                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 border-b border-line/60 px-4 py-3 last:border-b-0"
                  >
                    <HarnessIcon id={item.id} size={22} className="shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline">
                        <span className="text-[13.5px] font-medium text-ink">
                          {item.name}
                        </span>
                        <span className="ml-1.5 font-mono text-[12px] text-muted">
                          {fromVersion} → {toVersion}
                        </span>
                      </div>
                      <div className="mt-0.5">
                        {isUpdating ? (
                          <span
                            className="inline-flex max-w-full items-center gap-1.5 text-[12px] text-blue"
                            title={harnessUpdateProgress[item.id] ?? undefined}
                          >
                            <span
                              className="spinner !h-2.5 !w-2.5 shrink-0 !border-blue !border-t-transparent"
                              aria-hidden="true"
                            />
                            <span className="truncate">
                              {harnessUpdateProgress[item.id] || msg("正在后台安装…")}
                            </span>
                          </span>
                        ) : isCompleted ? (
                          <span className="text-[12px] text-ok">
                            {msg("已更新至 {version}，新会话生效", { version: result?.newVersion ?? item.latestVersion ?? "?" })}
                          </span>
                        ) : failed ? (
                          <p
                            className="line-clamp-3 text-[12px] text-danger"
                            title={result?.message ?? undefined}
                          >
                            {result?.message || msg("更新失败")}
                          </p>
                        ) : (
                          <span className="text-[12px] text-subtle">
                            {item.canUpdate === false ? msg("有新版本可用") : msg("在后台安装")}
                          </span>
                        )}
                      </div>
                      {failed && !isUpdating && (result?.canRetryWithoutTimeout || result?.canFallbackDirect) && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          {result?.canRetryWithoutTimeout && (
                            <button
                              type="button"
                              onClick={() => void handleUpdateOne(item.id, { noTimeout: true })}
                              className="rounded-[7px] bg-blue-soft px-2.5 py-1 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue/15"
                            >
                              {msg("不限超时下载")}
                            </button>
                          )}
                          {result?.canFallbackDirect && (
                            <button
                              type="button"
                              onClick={() => void handleUpdateOne(item.id, { bypassGuard: true })}
                              className="rounded-[7px] bg-blue-soft px-2.5 py-1 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue/15"
                            >
                              {msg("改用本机网络安装")}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0">
                      {isCompleted ? (
                        <span className="inline-flex items-center gap-1 text-[12px] font-medium text-ok">
                          <IconCheck size={13} />
                          <span>{msg("已更新")}</span>
                        </span>
                      ) : isUpdating ? (
                        <button
                          type="button"
                          disabled
                          className="inline-flex items-center gap-1.5 rounded-[8px] bg-hover/80 px-3 py-1.5 text-[12.5px] font-medium text-muted opacity-80"
                        >
                          <span
                            className="spinner !h-2.5 !w-2.5 !border-muted !border-t-transparent"
                            aria-hidden="true"
                          />
                          <span>{msg("更新中")}</span>
                        </button>
                      ) : item.canUpdate === false ? (
                        item.releaseUrl ? (
                          <button
                            type="button"
                            onClick={() => openReleaseUrl(item.releaseUrl)}
                            className="rounded-[8px] bg-hover/80 px-3 py-1.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-active"
                          >
                            {msg("查看发布")}
                          </button>
                        ) : (
                          <span className="text-[12px] text-muted">{msg("手动更新")}</span>
                        )
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleUpdateOne(item.id)}
                          className="rounded-[8px] bg-hover/80 px-3 py-1.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-active"
                        >
                          {failed ? msg("重试") : msg("更新")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line bg-surface/60 px-4 py-2.5">
              <span className="text-[12px] text-muted">{msg("更新运行环境不会重启 Helm")}</span>
              <button
                type="button"
                disabled={anyUpdating || updatablePendingIds.length === 0}
                onClick={() => void handleUpdateAll()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-[8px] bg-blue-soft px-3 py-1.5 text-[12.5px] font-medium text-blue transition-colors hover:bg-blue/15 disabled:opacity-50"
              >
                {anyUpdating ? (
                  <>
                    <span
                      className="spinner !h-2.5 !w-2.5 !border-blue !border-t-transparent"
                      aria-hidden="true"
                    />
                    <span>{msg("正在更新…")}</span>
                  </>
                ) : (
                  <span>{msg("全部更新")}</span>
                )}
              </button>
            </div>
          </>
        ) : (
          <>
            {visibleItems.length > 1 && (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line/70 px-4 py-2">
                {visibleItems.map((item) => {
                  const active = activeChangelogItem?.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedChangelogId(item.id)}
                      className={`inline-flex items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-[12px] transition-colors ${
                        active
                          ? "bg-active font-medium text-ink"
                          : "text-muted hover:bg-hover hover:text-ink"
                      }`}
                    >
                      <HarnessIcon id={item.id} size={13} />
                      <span>{item.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="max-h-[320px] min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {!changelogEntry || changelogEntry.loading ? (
                <div className="flex items-center justify-center gap-2 py-8 text-[12.5px] text-muted">
                  <span
                    className="spinner !h-3.5 !w-3.5 !border-blue !border-t-transparent"
                    aria-hidden="true"
                  />
                  <span>{msg("正在获取更新内容…")}</span>
                </div>
              ) : changelogData?.notes?.trim() ? (
                <Fragment>
                  {changelogVersion && (
                    <div className="mb-2.5 flex items-center gap-2">
                      <span className="inline-flex items-center rounded-full bg-blue-soft px-2 py-0.5 font-mono text-[11.5px] font-medium text-blue">
                        {formatVersionBadge(changelogVersion)}
                      </span>
                      {activeChangelogItem?.currentVersion &&
                        activeChangelogItem?.latestVersion &&
                        activeChangelogItem.currentVersion !== activeChangelogItem.latestVersion && (
                          <span className="font-mono text-[11.5px] text-muted">
                            {activeChangelogItem.currentVersion} → {activeChangelogItem.latestVersion}
                          </span>
                        )}
                    </div>
                  )}
                  <ChangelogNotesBody
                    notes={changelogData.notes}
                    onOpenUrl={openReleaseUrl}
                  />
                </Fragment>
              ) : (
                <div className="flex flex-col items-start gap-2.5 py-6 text-[12.5px] text-muted">
                  <p className="break-words leading-[1.5]">
                    {changelogData?.error || msg("暂无可展示的更新说明")}
                  </p>
                  {releaseUrl && (
                    <button
                      type="button"
                      onClick={() => openReleaseUrl(releaseUrl)}
                      className="rounded-[7px] bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
                    >
                      {msg("在浏览器查看发布说明")}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center justify-end border-t border-line bg-surface/60 px-4 py-2.5">
              <button
                type="button"
                disabled={!releaseUrl}
                onClick={() => openReleaseUrl(releaseUrl)}
                className="rounded-[7px] px-2 py-1 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
              >
                {msg("查看完整发布说明")}
              </button>
            </div>
          </>
        )}
      </div>
    ) : null;

  return (
    <>
      <div
        ref={cardRef}
        className="sidebar-update mb-1 rounded-[12px] border border-line bg-surface-elevated p-2.5 shadow-[var(--raised-shadow)]"
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={togglePopover}
            aria-expanded={open}
            className="-mx-1 -my-0.5 flex min-w-0 flex-1 items-center gap-2 rounded-[8px] px-1 py-0.5 text-left transition-colors hover:bg-hover/60"
          >
            {iconItems.length > 0 && (
              <span
                aria-hidden="true"
                className="flex shrink-0 items-center gap-1.5"
              >
                {iconItems.map((item) => (
                  <HarnessIcon key={item.id} id={item.id} size={16} />
                ))}
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-ink">
                {titleText}
              </span>
              {subtitleText && (
                <span
                  className={`block truncate text-[11.5px] ${!anyUpdating && failedItem ? "text-danger" : "text-muted"}`}
                  title={subtitleText}
                >
                  {subtitleText}
                </span>
              )}
            </span>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={togglePopover}
              aria-label={open ? msg("收起更新详情") : msg("展开更新详情")}
              aria-expanded={open}
              className="grid size-6 place-items-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconChevronRight
                size={14}
                className={`transition-transform duration-150 ${open ? "rotate-90" : ""}`}
              />
            </button>
            <button
              type="button"
              disabled={anyUpdating}
              onClick={handleDismiss}
              aria-label={msg("忽略本次更新提醒")}
              title={msg("忽略本次更新")}
              className="grid size-6 place-items-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40"
            >
              <IconX size={13} />
            </button>
          </div>
        </div>
        {anyUpdating ? (
          <button
            type="button"
            disabled
            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-[8px] bg-blue-soft px-3 py-1.5 text-[12.5px] font-medium text-blue transition-colors disabled:opacity-60"
          >
            <span
              className="spinner !h-3 !w-3 !border-blue !border-t-transparent"
              aria-hidden="true"
            />
            <span>{msg("正在更新…")}</span>
          </button>
        ) : noTimeoutItem ? (
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleUpdateOne(noTimeoutItem.id, { noTimeout: true })}
              className="flex-1 rounded-[8px] bg-blue-soft px-2.5 py-1.5 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              {msg("不限超时下载")}
            </button>
            <button
              type="button"
              onClick={() => void handleUpdateOne(noTimeoutItem.id)}
              className="rounded-[8px] bg-hover/80 px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:bg-active"
            >
              {msg("重试")}
            </button>
          </div>
        ) : fallbackItem ? (
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleUpdateOne(fallbackItem.id, { bypassGuard: true })}
              className="flex-1 rounded-[8px] bg-blue-soft px-2.5 py-1.5 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              {msg("改用本机网络安装")}
            </button>
            <button
              type="button"
              onClick={() => void handleUpdateOne(fallbackItem.id)}
              className="rounded-[8px] bg-hover/80 px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:bg-active"
            >
              {msg("重试")}
            </button>
          </div>
        ) : updatablePendingIds.length > 0 ? (
          <button
            type="button"
            onClick={() => void handleUpdateAll()}
            className="mt-2 w-full rounded-[8px] bg-blue-soft px-3 py-1.5 text-[12.5px] font-medium text-blue transition-colors hover:bg-blue/15 disabled:opacity-60"
          >
            {msg("全部更新")}
          </button>
        ) : pendingCount > 0 ? (
          <button
            type="button"
            onClick={togglePopover}
            className="mt-2 w-full rounded-[8px] bg-blue-soft px-3 py-1.5 text-[12.5px] font-medium text-blue transition-colors hover:bg-blue/15 disabled:opacity-60"
          >
            {msg("查看更新")}
          </button>
        ) : (
          <button
            type="button"
            onClick={closePopover}
            className="mt-2 w-full rounded-[8px] bg-blue-soft px-3 py-1.5 text-[12.5px] font-medium text-blue transition-colors hover:bg-blue/15 disabled:opacity-60"
          >
            {msg("关闭")}
          </button>
        )}
      </div>
      {popoverPanel && (typeof document !== "undefined" ? createPortal(popoverPanel, document.body) : popoverPanel)}
    </>
  );
}
