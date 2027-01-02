import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { IconCheck, IconChevronDown } from "./Icons";
import { HoverHighlight } from "./SelectionMotion";
import { isImeComposing } from "./ime";
import { MenuPresence } from "./MenuPresence";

export function SettingSelect({
  value,
  options,
  onChange,
  filterLabel,
  ariaLabel,
  title,
  placeholder,
  up,
  disabled,
  menuWidth,
  align,
  fullWidth,
  size = "sm",
}: {
  up?: boolean;
  disabled?: boolean;
  filterLabel?: string;
  ariaLabel?: string;
  title?: string;
  placeholder?: string;
  menuWidth?: string;
  align?: "start" | "end";
  fullWidth?: boolean;
  size?: "sm" | "md";
  value: string;
  options: readonly { value: string; label: string; icon?: ReactNode; fontFamily?: string; disabled?: boolean; hint?: string }[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [panelPlacement, setPanelPlacement] = useState<"top" | "bottom">(up ? "top" : "bottom");
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = options.findIndex((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    const option = optionRefs.current[index];
    (option?.disabled ? optionRefs.current.find(item => item && !item.disabled) : option)?.focus();
  }, [open, index]);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Prefer opening above the trigger when near the bottom of a scrollable pane
  // so dropdowns are not clipped or forced to jump the scroll position.
  useLayoutEffect(() => {
    const menu = list.current;
    const trigger = root.current;
    if (!open || !menu || !trigger) return;
    menu.style.top = "";
    menu.style.bottom = "";
    let resolvedPlacement: "top" | "bottom" = up ? "top" : "bottom";
    if (up) {
      setPanelPlacement(resolvedPlacement);
      return;
    }
    const pane = trigger.closest(".overflow-y-auto")?.getBoundingClientRect();
    const bottomLimit = pane ? Math.min(pane.bottom, window.innerHeight) : window.innerHeight;
    const topLimit = pane ? Math.max(pane.top, 0) : 0;
    const anchor = trigger.getBoundingClientRect();
    const space = menu.offsetHeight + 6;
    if (bottomLimit - anchor.bottom < space && anchor.top - topLimit >= space) {
      menu.style.top = "auto";
      menu.style.bottom = "calc(100% + 6px)";
      resolvedPlacement = "top";
    } else {
      menu.scrollIntoView({ block: "nearest" });
    }
    setPanelPlacement(resolvedPlacement);
  }, [open, up, options.length]);

  const isDisabled = Boolean(disabled) || options.length === 0;
  const label = options[selected]?.label ?? (value || placeholder || "");
  const isPlaceholder = selected < 0 && !value && Boolean(placeholder);
  const width = filterLabel || fullWidth ? "w-full" : "w-[220px] max-w-full";
  const resolvedMenuWidth =
    menuWidth ??
    (filterLabel
      ? "w-max min-w-[max(100%,200px)] max-w-[min(360px,calc(100vw-32px))]"
      : fullWidth
        ? "w-full min-w-[180px] max-w-[calc(100vw-32px)]"
        : "w-[220px] max-w-[calc(100vw-32px)]");
  const rootClass = filterLabel
    ? "relative min-w-0 max-w-[36%]"
    : fullWidth
      ? "relative w-full min-w-0"
      : "relative max-w-full";
  const triggerClass =
    size === "md" && !up
      ? `drawer-field flex h-9 ${width} items-center justify-between gap-2 px-3 text-ui text-ink transition-colors hover:bg-hover/40 focus-visible:outline-none aria-expanded:border-line-strong disabled:cursor-not-allowed disabled:opacity-55`
      : `setting-field ${fullWidth ? "flex" : "inline-flex"} h-8 ${width} items-center justify-between gap-2 rounded-lg ${up ? "px-1.5 text-muted" : "border border-line-default bg-canvas px-2.5 text-ink"} text-[12.5px] transition-colors hover:border-line-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60 aria-expanded:border-line-strong aria-expanded:bg-hover disabled:cursor-not-allowed disabled:opacity-55`;

  return (
    <div ref={root} className={rootClass}>
      <button
        type="button"
        disabled={isDisabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel ?? (filterLabel ? `${filterLabel}，${label}` : undefined)}
        title={title ?? label}
        onKeyDown={(event) => {
          if (isImeComposing(event) || !["ArrowDown", "ArrowUp"].includes(event.key) || !options.length) return;
          event.preventDefault();
          setIndex(Math.max(0, selected));
          setOpen(true);
        }}
        onClick={() => {
          if (isDisabled) return;
          setIndex(Math.max(0, selected));
          setOpen((current) => !current);
        }}
        className={triggerClass}
      >
        {options[selected]?.icon}
        <span className={`min-w-0 flex-1 truncate text-left ${isPlaceholder ? "text-subtle" : ""}`} style={{ fontFamily: options[selected]?.fontFamily }}>{label}</span>
        <IconChevronDown size={13} className="menu-chevron shrink-0 text-muted" />
      </button>
      <MenuPresence>{open && (
        <div
          ref={list}
          role="listbox"
          aria-label={ariaLabel ?? filterLabel}
          data-placement={panelPlacement}
          className={`popover-panel absolute ${
            up ? "left-0 bottom-full mb-1.5 max-h-72 rounded-[14px]" : `${align === "start" ? "left-0" : "right-0"} top-full mt-1.5 max-h-64`
          } z-30 ${resolvedMenuWidth} overflow-y-auto p-1.5`}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Tab") {
              setOpen(false);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopImmediatePropagation();
              setOpen(false);
              root.current?.querySelector("button")?.focus();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (!options.length) return;
              event.preventDefault();
              const delta = event.key === "ArrowDown" ? 1 : -1;
              for (let step = 1; step <= options.length; step++) {
                const next = (index + delta * step + options.length) % options.length;
                if (!options[next].disabled) { setIndex(next); break; }
              }
            }
          }}
        >
          <HoverHighlight />
          {options.map((option, i) => (
            <button
              key={option.value}
              ref={(element) => {
                optionRefs.current[i] = element;
              }}
              type="button"
              role="option"
              tabIndex={-1}
              disabled={option.disabled}
              title={option.hint ?? option.label}
              aria-selected={option.value === value}
              onFocus={() => setIndex(i)}
              onClick={() => {
                onChange(option.value);
                setOpen(false);
                root.current?.querySelector("button")?.focus();
              }}
              className={`menu-option flex w-full items-center ${
                up ? "gap-6 py-[7px] text-[13px]" : "gap-3 py-1.5 text-[12.5px]"
              } rounded-lg px-2.5 text-left text-ink transition-colors focus-visible:bg-hover focus:outline-none disabled:opacity-50 disabled:hover:bg-transparent`}
            >
              {option.icon}
              <span className="min-w-0 flex-1 truncate" style={{ fontFamily: option.fontFamily }}>{option.label}</span>
              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                {option.value === value && <IconCheck size={up ? 14 : 13} />}
              </span>
            </button>
          ))}
        </div>
      )}</MenuPresence>
    </div>
  );
}
