import { useEffect, useRef, useState, type ReactNode } from "react";
import { HoverHighlight } from "./SelectionMotion";
import { isImeComposing } from "./ime";
import { IconCheck, IconChevronDown } from "./Icons";
import { useBoundedPopover } from "./use-bounded-popover";
import { MenuPresence } from "./MenuPresence";

export const PILL_TRIGGER_CLASS = "inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12.5px]";

export interface PillOption {
  value: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  warn?: boolean;
  color?: string;
  disabled?: boolean;
}

export function PillMenu({
  label,
  options,
  value,
  onChange,
  warn = false,
  icon,
  align = "left",
  placement = "top",
  triggerClassName,
  disabled = false,
  title,
  ariaLabel,
}: {
  label: string;
  options: PillOption[];
  value: string;
  onChange: (value: string) => void;
  warn?: boolean;
  icon?: ReactNode;
  align?: "left" | "right";
  placement?: "top" | "bottom";
  triggerClassName?: string;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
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
  }, [open]);

  const hasDescriptions = options.some((option) => Boolean(option.description));
  const hasIcons = options.some((option) => Boolean(option.icon));
  const panelRef = useBoundedPopover(
    rootRef,
    open,
    () => setOpen(false),
    hasDescriptions ? (hasIcons ? 316 : 236) : 196,
    align,
    placement,
    { overflowY: "hidden" },
  );
  const menuWidthClass = hasDescriptions
    ? hasIcons
      ? "min-w-[316px] max-w-[calc(100vw-24px)]"
      : "min-w-[236px]"
    : "min-w-[164px]";
  const placementClass = placement === "bottom" ? "top-full mt-1.5" : "bottom-full mb-1.5";
  const defaultTriggerClass = `${PILL_TRIGGER_CLASS} shrink-0 whitespace-nowrap transition-colors hover:bg-hover ${
    warn ? "text-warn" : "text-muted hover:text-ink"
  }`;

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        className={triggerClassName ?? defaultTriggerClass}
      >
        {icon && <span className="inline-flex shrink-0 items-center">{icon}</span>}
        <span className="truncate">{label}</span>
        <IconChevronDown size={13} className="menu-chevron shrink-0 opacity-70" />
      </button>
      <MenuPresence>{open && (
        <div
          ref={panelRef}
          role="menu"
          data-placement={placement}
          className={`popover-panel absolute ${placementClass} ${
            align === "right" ? "right-0" : "left-0"
          } z-30 flex ${menuWidthClass} flex-col overflow-hidden p-1`}
        >
          <div className="relative isolate flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
            <HoverHighlight />
            {options.map((option) => {
              const active = option.value === value;
              const color = option.color ?? (option.warn ? "text-warn" : undefined);
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  disabled={option.disabled}
                  aria-checked={active}
                  onClick={() => {
                    onChange(option.value);
                    setOpen(false);
                  }}
                  className={`menu-option flex w-full shrink-0 ${
                    hasIcons
                      ? "items-center gap-2.5 px-2.5 py-2"
                      : "items-start justify-between gap-2.5 px-2.5 py-1.5"
                  } rounded-lg text-left transition-colors ${
                    active ? "bg-hover/70" : ""
                  } ${color ?? "text-ink"} disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent`}
                >
                  {hasIcons && (
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center ${
                        color ?? (active ? "text-ink" : "text-ink/75")
                      }`}
                    >
                      {option.icon}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium leading-snug">{option.label}</div>
                    {option.description && (
                      <div className="mt-0.5 text-[11.5px] leading-snug text-muted">
                        {option.description}
                      </div>
                    )}
                  </div>
                  {hasIcons ? (
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                      {active && (
                        <IconCheck size={14} className={color ?? "text-ink"} />
                      )}
                    </span>
                  ) : (
                    active && <IconCheck size={14} className="mt-0.5 shrink-0 text-ink" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}</MenuPresence>
    </div>
  );
}
