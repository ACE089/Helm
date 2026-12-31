import { useEffect, useMemo, useRef, useState } from "react";
import { IconCheck, IconChevronDown, IconFolder, IconFolderPlus, IconSearch, IconX } from "./Icons";
import { HoverHighlight } from "./SelectionMotion";
import { isImeComposing } from "./ime";
import { useBoundedPopover } from "./use-bounded-popover";
import { MenuPresence } from "./MenuPresence";
import { msg } from "../locale";

export function projectFolderName(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? cwd;
}

export function formatWorkspacePath(cwd: string): string {
  return cwd.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
}

export function collectKnownProjects(
  recentProjects: string[],
  managedProjects: string[],
  sessionCwds: string[],
  selectedCwd?: string | null,
): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const push = (cwd: string | null | undefined) => {
    const trimmed = cwd?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    list.push(trimmed);
  };
  for (const cwd of recentProjects) push(cwd);
  for (const cwd of managedProjects) push(cwd);
  for (const cwd of sessionCwds) push(cwd);
  if (selectedCwd) push(selectedCwd);
  return list;
}

export function filterWorkspaceProjects(projects: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return projects;
  return projects.filter((cwd) => {
    const name = projectFolderName(cwd).toLowerCase();
    const displayPath = formatWorkspacePath(cwd).toLowerCase();
    return name.includes(needle) || displayPath.includes(needle) || cwd.toLowerCase().includes(needle);
  });
}

export interface WorkspacePickerProps {
  id?: string;
  selectedCwd: string | null;
  projects: string[];
  onSelect: (cwd: string) => void;
  onPickOther: () => void | Promise<void>;
  align?: "left" | "right";
  placement?: "top" | "bottom";
  triggerClassName?: string;
  className?: string;
}

const SEARCH_THRESHOLD = 6;

export function WorkspacePicker({
  id,
  selectedCwd,
  projects,
  onSelect,
  onPickOther,
  align = "left",
  placement = "top",
  triggerClassName,
  className,
}: WorkspacePickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [menuMaxHeight, setMenuMaxHeight] = useState(320);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const showSearch = projects.length >= SEARCH_THRESHOLD;
  const filteredProjects = useMemo(
    () => (showSearch ? filterWorkspaceProjects(projects, query) : projects),
    [projects, query, showSearch],
  );
  const panelRef = useBoundedPopover(
    rootRef,
    open,
    () => setOpen(false),
    320,
    align,
    placement,
    { overflowY: "hidden" },
  );

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (showSearch) {
      searchRef.current?.focus({ preventScroll: true });
    }
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, showSearch]);

  const label = selectedCwd ? projectFolderName(selectedCwd) : msg("选择工作区");
  const defaultTriggerClass = `inline-flex max-w-[280px] items-center gap-1.5 rounded-lg px-2 py-1 text-[13px] font-medium transition-colors hover:bg-hover ${
    open
      ? "bg-hover text-ink"
      : selectedCwd
        ? "text-ink/85 hover:text-ink"
        : "text-muted hover:text-ink"
  }`;

  return (
    <div ref={rootRef} className={`relative inline-flex max-w-full ${className ?? ""}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={selectedCwd ? msg("当前工作区：{name}", { name: label }) : msg("选择工作区")}
        title={selectedCwd ?? msg("选择一个本地项目文件夹")}
        onClick={() => {
          if (!open && rootRef.current) {
            const rect = rootRef.current.getBoundingClientRect();
            const available = placement === "bottom" ? window.innerHeight - rect.bottom - 24 : rect.top - 60;
            setMenuMaxHeight(Math.min(340, Math.max(160, available)));
          }
          setOpen((prev) => !prev);
        }}
        className={triggerClassName ?? defaultTriggerClass}
      >
        <IconFolder
          size={15}
          className={`shrink-0 ${selectedCwd ? "text-ink/75" : "text-muted"}`}
        />
        <span className={`truncate ${triggerClassName ? (selectedCwd ? "text-ink" : "text-subtle") : ""}`}>
          {label}
        </span>
        <IconChevronDown
          size={13}
          className={`menu-chevron shrink-0 text-muted opacity-75 ${triggerClassName ? "ml-auto" : ""}`}
        />
      </button>

      <MenuPresence>{open && (
        <div
          ref={panelRef}
          role="menu"
          aria-label={msg("选择工作区")}
          data-placement={placement}
          style={{ maxHeight: menuMaxHeight }}
          className={`popover-panel absolute ${placement === "bottom" ? "top-full mt-1.5" : "bottom-full mb-1.5"} ${align === "right" ? "right-0" : "left-0"} z-30 flex w-[308px] max-w-[min(340px,calc(100vw-32px))] flex-col overflow-hidden p-1.5`}
        >
          {projects.length > 0 ? (
            <>
              {showSearch ? (
                <div className="mb-1.5 shrink-0 px-0.5 pt-0.5">
                  <div className="flex h-8 items-center gap-1.5 rounded-lg border border-line bg-canvas/80 px-2.5 text-muted focus-within:border-line-strong">
                    <IconSearch size={13} className="shrink-0" />
                    <input
                      ref={searchRef}
                      type="text"
                      value={query}
                      aria-label={msg("搜索工作区")}
                      placeholder={msg("搜索工作区")}
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      onChange={(event) => setQuery(event.target.value)}
                      className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-subtle"
                    />
                    {query && (
                      <button
                        type="button"
                        aria-label={msg("清除搜索")}
                        onClick={() => {
                          setQuery("");
                          searchRef.current?.focus({ preventScroll: true });
                        }}
                        className="rounded p-0.5 text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconX size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="shrink-0 px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted">
                  {msg("工作区")}
                </div>
              )}
              {filteredProjects.length > 0 ? (
                <div className="relative isolate flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain">
                  <HoverHighlight />
                  {filteredProjects.map((cwd) => {
                    const active = cwd === selectedCwd;
                    return (
                      <button
                        key={cwd}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        title={cwd}
                        onClick={() => {
                          onSelect(cwd);
                          setOpen(false);
                          triggerRef.current?.focus({ preventScroll: true });
                        }}
                        className={`menu-option flex w-full shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                          active ? "bg-hover/70" : ""
                        }`}
                      >
                        <IconFolder
                          size={14}
                          className={`shrink-0 ${active ? "text-ink" : "text-muted"}`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium leading-snug text-ink">
                            {projectFolderName(cwd)}
                          </div>
                          <div className="truncate font-mono text-[11px] leading-snug text-subtle">
                            {formatWorkspacePath(cwd)}
                          </div>
                        </div>
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                          {active && <IconCheck size={14} className="text-ink" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="px-2.5 py-3 text-center text-[12px] text-muted">
                  {msg("没有匹配的项目")}
                </div>
              )}
            </>
          ) : (
            <div className="px-2.5 py-2 text-[12px] text-muted">{msg("暂无最近项目")}</div>
          )}

          <div className="my-1 shrink-0 border-t border-line" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              void onPickOther();
            }}
            className="flex w-full shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:bg-hover"
          >
            <IconFolderPlus size={14} className="shrink-0 text-muted" />
            <span>{msg("选择其他文件夹…")}</span>
          </button>
        </div>
      )}</MenuPresence>
    </div>
  );
}
