import { useApp } from "../app-store";
import { msg } from "../locale";
import { projectNameOf } from "../sidebar-order";
import { IconCompose, IconSearch, IconSettings, IconSidebar } from "./Icons";
import { RailTooltip } from "./RailTooltip";
import { HoverHighlight } from "./SelectionMotion";
import { shortcutLabel } from "./shortcuts";
import { resolvePrimaryNewChatCwd, startPrimaryNewChat } from "./sidebar-new-chat";
import { AutomationEntry, CloudEntry, ScheduleEntry, TaskEntry, UsageEntry } from "./TaskEntry";

const railButton =
  "flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] text-muted transition-colors hover:bg-hover hover:text-ink";

export function expandAndFocusSessionSearch(): void {
  const state = useApp.getState();
  if (state.workspace.sidebarCollapsed) state.toggleSidebarCollapsed();
  const focusInput = (): boolean => {
    const input = document.querySelector<HTMLInputElement>("[data-session-search]");
    if (!input) return false;
    input.focus();
    input.select();
    return true;
  };
  requestAnimationFrame(() => {
    if (focusInput()) return;
    document.querySelector<HTMLButtonElement>("[data-session-search-trigger]")?.click();
    requestAnimationFrame(() => {
      if (focusInput()) return;
      document.querySelector<HTMLButtonElement>("[data-session-search-trigger]")?.click();
      requestAnimationFrame(() => {
        focusInput();
      });
    });
  });
}

export function SidebarRail() {
  const welcome = useApp((state) => !state.tasksOpen && !state.activeTabId);
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const primaryNewChatCwd = useApp((state) => resolvePrimaryNewChatCwd(state));
  const { toggleSidebarCollapsed, setSettingsOpen } = useApp.getState();

  return (
    <aside className="workspace-sidebar-rail relative flex h-full w-[72px] shrink-0 flex-col items-center bg-transparent">
      {/* macOS traffic-light clearance & top drag area */}
      <div data-tauri-drag-region className="h-12 w-full shrink-0" />

      <div className="relative isolate flex flex-col items-center gap-1.5">
        <HoverHighlight />
        <RailTooltip
          label={msg("展开侧边栏")}
          shortcut={shortcutLabel("sidebar", shortcuts)}
        >
          <button
            type="button"
            onClick={() => toggleSidebarCollapsed()}
            aria-label={msg("展开侧边栏 ({shortcut})", { shortcut: shortcutLabel("sidebar", shortcuts) })}
            className={railButton}
          >
            <IconSidebar size={16} />
          </button>
        </RailTooltip>

        <div className="my-1 h-px w-6 shrink-0 bg-line" aria-hidden="true" />

        <RailTooltip
          label={msg("新建会话")}
          detail={primaryNewChatCwd ? projectNameOf(primaryNewChatCwd) : undefined}
          shortcut={shortcutLabel("new-chat", shortcuts)}
        >
          <button
            type="button"
            onClick={() => void startPrimaryNewChat()}
            aria-label={
              primaryNewChatCwd
                ? msg("在 {name} 新建会话 ({shortcut})", {
                    name: projectNameOf(primaryNewChatCwd),
                    shortcut: shortcutLabel("new-chat", shortcuts),
                  })
                : msg("新建会话 ({shortcut})", { shortcut: shortcutLabel("new-chat", shortcuts) })
            }
            aria-current={welcome ? "page" : undefined}
            className="nav-row flex size-10 items-center justify-center"
          >
            <IconCompose size={16} />
          </button>
        </RailTooltip>

        <RailTooltip
          label={msg("搜索")}
          shortcut={shortcutLabel("search", shortcuts)}
        >
          <button
            type="button"
            onClick={expandAndFocusSessionSearch}
            aria-label={msg("搜索会话 ({shortcut})", { shortcut: shortcutLabel("search", shortcuts) })}
            className="nav-row flex size-10 items-center justify-center"
          >
            <IconSearch size={16} />
          </button>
        </RailTooltip>

        <TaskEntry rail />
        <ScheduleEntry rail />
        <UsageEntry rail />
        <AutomationEntry rail />
        <CloudEntry rail />
      </div>

      {/* Middle window drag spacer */}
      <div data-tauri-drag-region className="min-h-4 w-full flex-1" />

      {/* Bottom settings trigger */}
      <div className="flex shrink-0 flex-col items-center pb-3 pt-1">
        <RailTooltip
          label={msg("设置")}
          shortcut={shortcutLabel("settings", shortcuts)}
        >
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label={msg("设置 ({shortcut})", { shortcut: shortcutLabel("settings", shortcuts) })}
            className={railButton}
          >
            <IconSettings size={16} />
          </button>
        </RailTooltip>
      </div>
    </aside>
  );
}
