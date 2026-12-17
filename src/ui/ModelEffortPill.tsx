import { useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import { EffortParticleSlider, type EffortParticleOption } from "./EffortParticleSlider";
import { IconCheck, IconChevronDown, IconChevronRight } from "./Icons";
import { isImeComposing } from "./ime";
import { PILL_TRIGGER_CLASS } from "./PillMenu";

export const EFFORT_LABELS: Record<string, string> = {
  none: "关",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
  ultra: "极高",
};

export function formatEffortLabel(value: string, fallback?: string): string {
  const key = value.trim().toLowerCase();
  return EFFORT_LABELS[key] ?? fallback ?? value;
}

export interface UnifiedModelOption {
  value: string;
  label: string;
  description?: string;
}

export function UnifiedModelEffortPill({
  modelLabel,
  modelSubtitle,
  modelValue,
  modelOptions,
  onModelChange,
  effortLabel,
  effortValue,
  effortOptions,
  onEffortChange,
  onEffortReset,
  effortResetDisabled = false,
  disabled = false,
  align = "right",
  sideChat = false,
  triggerTitle,
  open,
  onOpenChange,
}: {
  modelLabel: string;
  modelSubtitle?: string;
  modelValue?: string;
  modelOptions: UnifiedModelOption[];
  onModelChange?: (value: string) => void;
  effortLabel?: string;
  effortValue?: string;
  effortOptions: EffortParticleOption[];
  onEffortChange?: (value: string) => void;
  onEffortReset?: () => void;
  effortResetDisabled?: boolean;
  disabled?: boolean;
  align?: "left" | "right";
  sideChat?: boolean;
  triggerTitle?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const uiFont = useApp((s) => s.settings.uiFont);
  const rootRef = useRef<HTMLDivElement>(null);
  const hasEffort = effortOptions.length > 0 && Boolean(onEffortChange);
  const hasModels = modelOptions.length > 0 && Boolean(onModelChange);
  const [view, setView] = useState<"slider" | "models">(hasEffort ? "slider" : "models");

  // Reset popover view whenever it opens or when effort availability changes.
  useEffect(() => {
    if (open) {
      setView(hasEffort ? "slider" : "models");
    }
  }, [open, hasEffort]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        if (view === "models" && hasEffort) {
          setView("slider");
        } else {
          onOpenChange(false);
        }
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, view, hasEffort, onOpenChange]);

  const resolvedTitle = triggerTitle ?? (effortLabel ? `${modelLabel} ${effortLabel}` : modelLabel);

  return (
    <div
      ref={rootRef}
      className="relative min-w-0 shrink"
      style={
        uiFont === "system"
          ? {
              fontFamily:
                '-apple-system, BlinkMacSystemFont, "PingFang SC", "Platform Chinese", system-ui, sans-serif',
            }
          : undefined
      }
    >
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={resolvedTitle}
        onClick={() => onOpenChange(!open)}
        className={`${
          sideChat
            ? "inline-flex h-6 items-center gap-1.5 rounded-lg px-2 text-[12.5px] aria-expanded:bg-hover"
            : PILL_TRIGGER_CLASS
        } min-w-0 ${
          sideChat ? "max-w-[min(100%,196px)]" : "max-w-[min(100%,220px)]"
        } shrink whitespace-nowrap text-muted transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50`}
      >
        <span className="truncate text-ui font-normal text-ink">{modelLabel}</span>
        {effortLabel && (
          <span
            className={`shrink-0 rounded-[5px] px-1.5 py-px text-ui-sm font-medium text-muted ${
              sideChat ? "leading-[14px]" : "bg-hover leading-[15px]"
            }`}
          >
            {effortLabel}
          </span>
        )}
        <IconChevronDown
          size={13}
          className={`shrink-0 opacity-65 ${sideChat ? "transition-transform" : ""} ${
            sideChat && open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={view === "models" ? "选择模型" : "模型与思考强度"}
          className={`popover-panel absolute bottom-full ${
            align === "left" ? "left-0" : "right-0"
          } z-30 mb-2 ${
            sideChat
              ? "w-[248px] max-w-[calc(100vw-48px)] p-1.5"
              : `w-[280px] max-w-[calc(100vw-24px)] ${
                  view === "slider" && hasEffort && onEffortChange ? "px-2.5 py-1.5" : "p-2.5"
                }`
          }`}
        >
          {view === "slider" && hasEffort && onEffortChange ? (
            <EffortParticleSlider
              label="思考强度"
              subtitle={modelSubtitle ?? modelLabel}
              onSubtitleClick={hasModels ? () => setView("models") : undefined}
              options={effortOptions}
              value={effortValue ?? ""}
              onReset={onEffortReset}
              resetDisabled={effortResetDisabled}
              onChange={onEffortChange}
            />
          ) : (
            <div className="flex flex-col gap-1">
              {(!sideChat || hasEffort) && (
                <div className="flex items-center gap-1.5 px-1 pb-0.5">
                  {hasEffort && (
                    <button
                      type="button"
                      onClick={() => setView("slider")}
                      title="返回思考强度"
                      aria-label="返回思考强度"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconChevronRight size={14} className="rotate-180" />
                    </button>
                  )}
                  <span className="px-1 text-ui-sm font-medium text-muted">选择模型</span>
                </div>
              )}
              <div
                className={`flex flex-col gap-0.5 overflow-y-auto ${
                  sideChat ? "max-h-[min(168px,32vh)]" : "max-h-[260px]"
                }`}
              >
                {modelOptions.map((item) => {
                  const active = item.value === modelValue;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      aria-pressed={sideChat ? active : undefined}
                      title={
                        sideChat
                          ? item.description
                            ? `${item.label} · ${item.description}`
                            : item.label
                          : undefined
                      }
                      onClick={() => {
                        onModelChange?.(item.value);
                        if (hasEffort) {
                          setView("slider");
                        } else {
                          onOpenChange(false);
                        }
                      }}
                      className={
                        sideChat
                          ? `flex min-h-7 w-full shrink-0 items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-left transition-colors ${
                              active ? "bg-blue-soft text-ink" : "hover:bg-hover"
                            }`
                          : `flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover ${
                              active ? "bg-hover/70" : ""
                            }`
                      }
                    >
                      {sideChat ? (
                        <>
                          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                            <span
                              className={`truncate text-ui ${item.value === "" ? "shrink-0" : ""} ${
                                active ? "font-medium" : "font-normal"
                              }`}
                            >
                              {item.label}
                            </span>
                            {item.value === "" && item.description && (
                              <span className="min-w-0 flex-1 truncate text-ui-sm text-muted">
                                {item.description}
                              </span>
                            )}
                          </span>
                          {active && <IconCheck size={14} className="shrink-0 text-blue" />}
                        </>
                      ) : (
                        <>
                          <div className="min-w-0 flex-1">
                            <div
                              className={`truncate text-ui ${
                                active ? "font-medium text-ink" : "font-normal text-ink/90"
                              }`}
                            >
                              {item.label}
                            </div>
                            {item.description && (
                              <div className="truncate text-ui-xs text-muted">
                                {item.description}
                              </div>
                            )}
                          </div>
                          {active && <IconCheck size={14} className="shrink-0 text-ink" />}
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
