import { useApp } from "../app-store";
import { msg } from "../locale";
import type { SidebarNavStyle, SidebarView } from "../settings";
import { Disclosure } from "./AnimatedHeight";
import {
  HarnessIcon,
  IconAutomation,
  IconCheck,
  IconClock,
  IconCompose,
  IconFolder,
  IconLayers,
  IconSettings,
  IconTasks,
} from "./Icons";
import { ParticleGlyph, StatusDot } from "./SidebarStatus";

function LayoutPreview({ view }: { view: SidebarView }) {
  return <span aria-hidden="true" className="theme-scene sidebar-sample">
    {view === "cards" && (
      <span className="mb-1 grid grid-cols-2 gap-1">
        {["", "A", "B", "C"].map((letter, index) =>
          <span key={letter} className={`flex items-center gap-1 rounded-[5px] bg-ink/5 p-1 ${!index ? "ring-1 ring-inset ring-ink/40" : ""}`}>
            <span className={`flex size-3 shrink-0 items-center justify-center rounded-[3px] text-[8px] font-semibold ${[
              "bg-ink/10", "bg-blue-soft text-blue", "bg-ok-soft text-ok", "bg-warn-soft text-warn",
            ][index]}`}>{letter || <IconLayers size={9} />}</span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <i className="h-[3px] w-4/5 rounded-full bg-ink/45" />
              <i className="h-0.5 w-1/2 rounded-full bg-ink/20" />
            </span>
          </span>)}
      </span>
    )}
    {(view === "cards" ? [0, 1] : [0, 1, 2, 3]).map(i =>
      <span key={i} className="block">
        {view === "grouped" && i % 2 === 0 && (
          <span className="flex h-4 items-center gap-1 px-1"><IconFolder size={11} />
            <i className="h-1 w-1/3 rounded-full bg-ink/40" /></span>
        )}
        <span className={`flex items-center gap-1.5 rounded-[5px] px-1 ${view === "flat" ? "h-[25px]" : "h-4"}
          ${i === 0 ? "bg-active" : ""} ${view === "grouped" ? "ml-3" : ""}`}>
          <HarnessIcon id={i % 2 ? "codex" : "claude"} size={12} />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <i className="h-1 rounded-full bg-ink/40" style={{ width: ["88%", "62%", "76%", "52%"][i] }} />
            {view === "flat" && <i className="h-[3px] w-1/3 rounded-full bg-ink/20" />}
          </span>
          {i === 0 ? <ParticleGlyph state="running" harness="claude" size={14} />
            : i === 1 ? <span className="flex size-[14px] shrink-0 items-center justify-center"><StatusDot tone="unread" size={7} /></span>
            : <i className="h-[3px] w-[12%] rounded-full bg-ink/20" />}
        </span>
      </span>)}
  </span>;
}

function NavStylePreview({ style }: { style: SidebarNavStyle }) {
  if (style === "rail") {
    return (
      <span aria-hidden="true" className="theme-scene sidebar-nav-sample sidebar-nav-sample-rail">
        <span className="flex w-7 shrink-0 flex-col items-center justify-between border-r border-line py-2">
          <span className="flex flex-col items-center gap-1 text-muted">
            <span className="flex size-4 items-center justify-center rounded-[4px]">
              <IconCompose size={10} />
            </span>
            <span className="flex size-4 items-center justify-center rounded-[4px] bg-active text-ink-strong">
              <IconTasks size={10} />
            </span>
            <span className="flex size-4 items-center justify-center rounded-[4px]">
              <IconClock size={10} />
            </span>
            <span className="flex size-4 items-center justify-center rounded-[4px]">
              <IconAutomation size={10} />
            </span>
          </span>
          <span className="flex size-4 items-center justify-center rounded-[4px] text-muted">
            <IconSettings size={10} />
          </span>
        </span>
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 px-2 py-2">
          <span className="mb-1 grid grid-cols-3 gap-0.5 rounded-[4px] bg-ink/[0.05] p-0.5">
            <i className="h-1.5 rounded-[2px] bg-canvas shadow-[0_0.5px_1px_rgb(0_0_0/0.12)]" />
            <i className="h-1.5 rounded-[2px]" />
            <i className="h-1.5 rounded-[2px]" />
          </span>
          {[0, 1, 2].map((i) => (
            <span key={i} className="block">
              {i !== 1 && (
                <span className="flex h-3.5 items-center gap-1 px-0.5">
                  <IconFolder size={10} />
                  <i className="h-1 rounded-full bg-ink/40" style={{ width: i === 0 ? "36%" : "28%" }} />
                </span>
              )}
              <span className={`ml-2.5 flex h-3.5 items-center gap-1 rounded-[4px] px-1 ${i === 0 ? "bg-active" : ""}`}>
                <HarnessIcon id={i % 2 ? "codex" : "claude"} size={10} />
                <i className="h-1 rounded-full bg-ink/40" style={{ width: ["78%", "56%", "66%"][i] }} />
              </span>
            </span>
          ))}
        </span>
      </span>
    );
  }

  return (
    <span aria-hidden="true" className="theme-scene sidebar-nav-sample">
      <span className="flex flex-col gap-0.5">
        <span className="flex h-3.5 items-center gap-1.5 rounded-[4px] bg-active px-1 text-ink-strong">
          <IconCompose size={10} />
          <i className="h-1 w-2/5 rounded-full bg-ink/45" />
        </span>
        <span className="flex h-3.5 items-center gap-1.5 px-1 text-muted">
          <IconTasks size={10} />
          <i className="h-1 w-1/3 rounded-full bg-ink/30" />
        </span>
        <span className="flex h-3.5 items-center gap-1.5 px-1 text-muted">
          <IconAutomation size={10} />
          <i className="h-1 w-1/4 rounded-full bg-ink/30" />
        </span>
      </span>
      <span className="my-1.5 h-px bg-line" />
      <span className="flex flex-col gap-0.5">
        <span className="flex h-3.5 items-center gap-1 px-1">
          <IconFolder size={10} />
          <i className="h-1 w-1/3 rounded-full bg-ink/40" />
        </span>
        <span className="ml-3 flex h-3.5 items-center gap-1.5 rounded-[4px] px-1">
          <HarnessIcon id="claude" size={10} />
          <i className="h-1 w-3/4 rounded-full bg-ink/40" />
        </span>
        <span className="ml-3 flex h-3.5 items-center gap-1.5 rounded-[4px] px-1">
          <HarnessIcon id="codex" size={10} />
          <i className="h-1 w-1/2 rounded-full bg-ink/35" />
        </span>
      </span>
    </span>
  );
}

export function SidebarLayoutPicker() {
  const selected = useApp(state => state.workspace.sidebarView);
  const navStyle = useApp(state => state.workspace.sidebarNavStyle ?? "inline");
  const choices: Record<SidebarView, string> = {
    grouped: msg("按项目分组"), flat: msg("平铺列表"), cards: msg("项目卡片"),
  };
  const navChoices: Record<SidebarNavStyle, string> = {
    inline: msg("顶部列表"), rail: msg("左侧图标栏"),
  };
  return (
    <div>
      <div role="group" aria-label={msg("侧边栏布局")} className="theme-choices">
        {Object.entries(choices).map(([id, label]) => {
          const view = id as SidebarView;
          return <button key={view} type="button" className="theme-choice focus-visible:outline-blue"
            aria-label={label} aria-pressed={view === selected} onClick={() => useApp.getState().setSidebarView(view)}>
            <LayoutPreview view={view} />
            <span className="theme-label flex min-w-0 items-center justify-center gap-1.5">
              {label}{view === selected && <IconCheck size={14} />}
            </span>
          </button>;
        })}
      </div>
      <div className="-mx-1.5">
        <Disclosure>
          {selected === "grouped" && (
            <div className="px-1.5 pb-1.5 pt-7">
              <h3 className="mb-3 text-ink">{msg("导航栏样式")}</h3>
              <div role="group" aria-label={msg("导航栏样式")} className="theme-choices">
                {Object.entries(navChoices).map(([id, label]) => {
                  const style = id as SidebarNavStyle;
                  return (
                    <button
                      key={style}
                      type="button"
                      className="theme-choice focus-visible:outline-blue"
                      aria-label={label}
                      aria-pressed={style === navStyle}
                      onClick={() => useApp.getState().setSidebarNavStyle(style)}
                    >
                      <NavStylePreview style={style} />
                      <span className="theme-label flex min-w-0 items-center justify-center gap-1.5">
                        {label}{style === navStyle && <IconCheck size={14} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Disclosure>
      </div>
    </div>
  );
}
