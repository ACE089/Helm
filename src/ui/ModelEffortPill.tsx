import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatedHeight } from "./AnimatedHeight";
import { MenuPresence } from "./MenuPresence";
import { useApp } from "../app-store";
import { EffortBoltIcon, EffortParticleSlider, type EffortParticleOption } from "./EffortParticleSlider";
import { EFFORT_LABELS } from "../harness";
import { msg } from "../locale";
import { IconChevronDown, IconChevronRight } from "./Icons";
import { ModelEffortList, type ModelEffortOption } from "./ModelEffortList";
import { isImeComposing } from "./ime";
import { PILL_TRIGGER_CLASS } from "./PillMenu";
import { useBoundedPopover } from "./use-bounded-popover";

export { EFFORT_LABELS };

export function formatEffortLabel(value: string, fallback?: string): string {
  const key = value.trim().toLowerCase();
  return EFFORT_LABELS[key] ?? fallback ?? value;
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
  showFastToggle = false,
  fastActive = false,
  onToggleFast,
  fastDisabled = false,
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
  modelOptions: ModelEffortOption[];
  onModelChange?: (value: string) => void;
  effortLabel?: string;
  effortValue?: string;
  effortOptions: EffortParticleOption[];
  onEffortChange?: (value: string) => void;
  onEffortReset?: () => void;
  effortResetDisabled?: boolean;
  showFastToggle?: boolean;
  fastActive?: boolean;
  onToggleFast?: () => void;
  fastDisabled?: boolean;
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
  const [choosingModel, setChoosingModel] = useState(false);
  const showModels = !hasEffort || (hasModels && choosingModel);
  const panelRef = useBoundedPopover(
    rootRef,
    open,
    () => onOpenChange(false),
    sideChat ? 248 : 304,
    align,
    "top",
    { overflowY: showModels ? "hidden" : "auto" },
  );
  // A panel reopened during its exit is still mounted. Restore the roving
  // keyboard target even when the slider/list mount effect won't run again.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel || panel.contains(document.activeElement)) return;
    panel.querySelector<HTMLElement>('[role="slider"][tabindex="0"], [role="option"][tabindex="0"]')
      ?.focus({ preventScroll: true });
  }, [open, panelRef]);

  const dismiss = () => {
    onOpenChange(false);
    rootRef.current?.querySelector("button")?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!open || !hasEffort) setChoosingModel(false);
    if (open && disabled) onOpenChange(false);
  }, [open, disabled, hasEffort, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (showModels && hasEffort) {
          setChoosingModel(false);
        } else {
          dismiss();
        }
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, showModels, hasEffort, onOpenChange]);

  const baseTitle = triggerTitle ?? (effortLabel ? `${modelLabel} ${effortLabel}` : modelLabel);
  const resolvedTitle = showFastToggle && fastActive ? `${baseTitle} · ${msg("快速模式")}` : baseTitle;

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
            ? "inline-flex h-6 items-center gap-1.5 rounded-lg px-2 text-[12.5px]"
            : PILL_TRIGGER_CLASS
        } min-w-0 ${
          sideChat ? "max-w-[min(100%,196px)]" : "max-w-[min(100%,220px)]"
        } shrink whitespace-nowrap text-muted aria-expanded:bg-hover transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50`}
      >
        {showFastToggle && fastActive && (
          <EffortBoltIcon size={12.5} filled className="text-[#8b5cf6]" />
        )}
        <span className="truncate text-ui font-normal text-ink">{modelLabel}</span>
        {effortLabel && (
          <span
            className={`max-w-[45%] shrink-0 truncate rounded-[5px] px-1.5 py-0.5 text-ui-sm font-medium ${
              open ? "bg-blue-soft text-blue" : "bg-hover text-muted"
            }`}
          >
            {effortLabel}
          </span>
        )}
        <IconChevronDown size={13} className="menu-chevron opacity-65" />
      </button>

      <MenuPresence>{open && (
        <div
          ref={panelRef}
          data-placement="top"
          role="dialog"
          aria-label={showModels ? msg("选择模型") : msg("模型与思考强度")}
          className={`popover-panel absolute bottom-full z-30 mb-2 flex flex-col rounded-[14px] p-2 ${align === "left" ? "left-0" : "right-0"} ${sideChat ? "w-[248px]" : "w-[304px]"} max-w-[calc(100vw-24px)]`}
        >
          <AnimatedHeight className="model-picker-view">
            {!showModels && onEffortChange ? (
              <EffortParticleSlider
                subtitle={modelSubtitle ?? modelLabel}
                onSubtitleClick={hasModels ? () => setChoosingModel(true) : undefined}
                options={effortOptions}
                value={effortValue}
                onReset={onEffortReset}
                resetDisabled={effortResetDisabled}
                onChange={onEffortChange}
                onDismiss={dismiss}
                compact={sideChat}
                showFastToggle={showFastToggle}
                fastActive={fastActive}
                onToggleFast={fastDisabled ? undefined : onToggleFast}
              />
            ) : (
              <>
                {(!sideChat || hasEffort) && (
                  <div className="mb-1 flex h-7 shrink-0 items-center gap-1.5 px-1 text-ui-sm font-medium text-muted">
                    {hasEffort && (
                      <button
                        type="button"
                        onClick={() => setChoosingModel(false)}
                        title={msg("返回思考强度")}
                        aria-label={msg("返回思考强度")}
                        className="flex size-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconChevronRight size={14} className="rotate-180" />
                      </button>
                    )}
                    {msg("选择模型")}
                  </div>
                )}
                <ModelEffortList
                  label={msg("选择模型")}
                  options={modelOptions}
                  value={modelValue}
                  compact={sideChat}
                  onSelect={(value) => {
                    onModelChange?.(value);
                    if (hasEffort) setChoosingModel(false);
                    else dismiss();
                  }}
                />
                {showFastToggle && !hasEffort && (
                  <div className="mt-1 border-t border-line pt-1.5">
                    <button
                      type="button"
                      onClick={onToggleFast}
                      disabled={disabled || fastDisabled || !onToggleFast}
                      aria-pressed={fastActive}
                      title={fastActive ? msg("关闭快速模式") : msg("开启快速模式")}
                      aria-label={fastActive ? msg("关闭快速模式") : msg("开启快速模式")}
                      className="flex h-7 w-full items-center gap-1.5 rounded-lg px-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50"
                    >
                      <EffortBoltIcon
                        size={13.5}
                        filled={fastActive}
                        className={fastActive ? "text-[#8b5cf6]" : "text-muted"}
                      />
                      <span className="mr-auto shrink-0">{msg("快速模式")}</span>
                      <span
                        aria-hidden="true"
                        className={`relative inline-flex h-[16px] w-[28px] shrink-0 items-center rounded-full transition-colors ${
                          fastActive ? "bg-[#8b5cf6]" : "bg-[color-mix(in_srgb,var(--ink)_18%,transparent)]"
                        }`}
                      >
                        <span
                          className={`inline-block h-3 w-3 rounded-full bg-[var(--control-thumb,#ffffff)] shadow-xs transition-transform motion-reduce:transition-none ${
                            fastActive ? "translate-x-[14px]" : "translate-x-[2px]"
                          }`}
                        />
                      </span>
                    </button>
                  </div>
                )}
              </>
            )}
          </AnimatedHeight>
        </div>
      )}</MenuPresence>
    </div>
  );
}
