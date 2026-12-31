import { useApp } from "../app-store";
import { msg } from "../locale";
import type { SidebarView } from "../settings";
import { HarnessIcon, IconCheck, IconFolder, IconLayers } from "./Icons";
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

export function SidebarLayoutPicker() {
  const selected = useApp(state => state.workspace.sidebarView);
  const choices: Record<SidebarView, string> = {
    grouped: msg("按项目分组"), flat: msg("平铺列表"), cards: msg("项目卡片"),
  };
  return <div role="group" aria-label={msg("侧边栏布局")} className="theme-choices">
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
  </div>;
}
