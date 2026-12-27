import { useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import { EffortParticleSlider, type EffortParticleOption } from "./EffortParticleSlider";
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
            ? "inline-flex h-6 items-center gap-1.5 rounded-lg px-2 text-[12.5px]"
            : PILL_TRIGGER_CLASS
        } min-w-0 ${
          sideChat ? "max-w-[min(100%,196px)]" : "max-w-[min(100%,220px)]"
        } shrink whitespace-nowrap text-muted aria-expanded:bg-hover transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50`}
      >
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
        <IconChevronDown
          size={13}
          className={`opacity-65 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={showModels ? msg("选择模型") : msg("模型与思考强度")}
          className={`popover-panel absolute bottom-full z-30 mb-2 flex flex-col rounded-[14px] p-2 ${align === "left" ? "left-0" : "right-0"} ${sideChat ? "w-[248px]" : "w-[304px]"} max-w-[calc(100vw-24px)]`}
        >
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
            </>
          )}
        </div>
      )}
    </div>
  );
}
