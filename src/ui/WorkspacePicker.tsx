import { useEffect, useRef, useState } from "react";
import { IconCheck, IconChevronDown, IconFolder, IconFolderPlus } from "./Icons";
import { isImeComposing } from "./ime";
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

export interface WorkspacePickerProps {
  selectedCwd: string | null;
  projects: string[];
  onSelect: (cwd: string) => void;
  onPickOther: () => void | Promise<void>;
  align?: "left" | "right";
  placement?: "top" | "bottom";
}

export function WorkspacePicker({
  selectedCwd,
  projects,
  onSelect,
  onPickOther,
  align = "left",
  placement = "top",
}: WorkspacePickerProps) {
  const [open, setOpen] = useState(false);
  const [menuMaxHeight, setMenuMaxHeight] = useState(320);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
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
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const label = selectedCwd ? projectFolderName(selectedCwd) : msg("选择工作区");

  return (
    <div ref={rootRef} className="relative inline-flex max-w-full">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={selectedCwd ? msg("当前工作区：{name}", { name: label }) : msg("选择工作区")}
        title={selectedCwd ?? msg("选择一个本地项目文件夹")}
        onClick={() => {
          if (!open && rootRef.current) {
            const rect = rootRef.current.getBoundingClientRect();
            const available = placement === "bottom" ? window.innerHeight - rect.bottom - 24 : rect.top - 60;
            setMenuMaxHeight(Math.max(120, available));
          }
          setOpen((prev) => !prev);
        }}
        className={`inline-flex max-w-[280px] items-center gap-1.5 rounded-lg px-2 py-1 text-[13px] font-medium transition-colors hover:bg-hover ${
          open
            ? "bg-hover text-ink"
            : selectedCwd
              ? "text-ink/85 hover:text-ink"
              : "text-muted hover:text-ink"
        }`}
      >
        <IconFolder
          size={15}
          className={`shrink-0 ${selectedCwd ? "text-ink/75" : "text-muted"}`}
        />
        <span className="truncate">{label}</span>
        <IconChevronDown size={13} className="shrink-0 text-muted opacity-75" />
      </button>

      {open && (
        <div
          role="menu"
          aria-label={msg("选择工作区")}
          style={{ maxHeight: menuMaxHeight }}
          className={`popover-panel absolute ${placement === "bottom" ? "top-full mt-1.5" : "bottom-full mb-1.5"} ${align === "right" ? "right-0" : "left-0"} z-30 w-[308px] max-w-[min(340px,calc(100vw-32px))] overflow-y-auto p-1.5`}
        >
          {projects.length > 0 ? (
            <>
              <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted">{msg("工作区")}</div>
              <div className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto">
                {projects.map((cwd) => {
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
                      }}
                      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover ${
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
            </>
          ) : (
            <div className="px-2.5 py-2 text-[12px] text-muted">{msg("暂无最近项目")}</div>
          )}

          <div className="my-1 border-t border-line" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              void onPickOther();
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:bg-hover"
          >
            <IconFolderPlus size={14} className="shrink-0 text-muted" />
            <span>{msg("选择其他文件夹…")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
