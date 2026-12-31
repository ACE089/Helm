import { useLayoutEffect, useRef, useState } from "react";
import { IconCheck } from "./Icons";
import { isImeComposing } from "./ime";
import { HoverHighlight } from "./SelectionMotion";

export interface ModelEffortOption {
  value: string;
  label: string;
  headerLabel?: string;
  description?: string;
}

export function ModelEffortList({
  label,
  options,
  value,
  onSelect,
  compact = false,
  disabled = false,
}: {
  label: string;
  options: ModelEffortOption[];
  value?: string;
  onSelect: (value: string) => void;
  compact?: boolean;
  disabled?: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  const selected = options.findIndex((option) => option.value === value);
  const [focused, setFocused] = useState(Math.max(selected, 0));

  useLayoutEffect(() => {
    const root = list.current;
    const item = root?.querySelector<HTMLButtonElement>('button[tabindex="0"]');
    if (!root || !item) return;
    item.focus({ preventScroll: true });
    root.scrollTop = item.offsetTop - (root.clientHeight - item.offsetHeight) / 2;
  }, []);

  return (
    <div
      ref={list}
      role="listbox"
      aria-label={label}
      className={`relative isolate min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain ${compact ? "max-h-[min(192px,32vh)]" : "max-h-[min(268px,40vh)]"}`}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        const items = event.currentTarget.querySelectorAll("button");
        let next: number;
        switch (event.key) {
          case "ArrowUp": next = Math.max(0, focused - 1); break;
          case "ArrowDown": next = Math.min(items.length - 1, focused + 1); break;
          case "Home": next = 0; break;
          case "End": next = items.length - 1; break;
          default: return;
        }
        event.preventDefault();
        event.stopPropagation();
        items[next]?.focus();
      }}
    >
      <HoverHighlight />
      {options.map((item, index) => {
        const active = index === selected;
        const name = item.headerLabel ?? item.label;
        return (
          <button
            key={item.value}
            type="button"
            role="option"
            disabled={disabled}
            tabIndex={index === focused ? 0 : -1}
            onFocus={() => setFocused(index)}
            aria-selected={active}
            title={item.description ? `${name} · ${item.description}` : name}
            onClick={() => onSelect(item.value)}
            className={`menu-option flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue/60 ${active ? "bg-blue-soft font-medium" : ""}`}
          >
            <span className={`min-w-0 flex-1 ${compact ? "flex items-baseline gap-1.5" : ""}`}>
              <span className={`block truncate text-ink ${compact && !item.value ? "shrink-0" : ""}`}>{name}</span>
              {item.description && (!compact || !item.value) && (
                <span className="block truncate text-ui-xs font-normal text-muted">{item.description}</span>
              )}
            </span>
            {active && <IconCheck size={15} className="text-blue" />}
          </button>
        );
      })}
    </div>
  );
}
