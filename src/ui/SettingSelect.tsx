import { useEffect, useRef, useState } from "react";
import { IconCheck, IconChevronDown } from "./Icons";
import { isImeComposing } from "./ime";

export function SettingSelect({ value, options, onChange }: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = options.findIndex((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[index]?.focus();
  }, [open, index]);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return <div ref={root} className="relative">
    <button type="button" aria-haspopup="listbox" aria-expanded={open}
      onClick={() => { setIndex(Math.max(0, selected)); setOpen((current) => !current); }}
      className="inline-flex h-8 w-[220px] items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-2.5 text-[12.5px] text-ink transition-colors hover:border-line-strong hover:bg-hover">
      <span className="min-w-0 truncate">{options[selected]?.label ?? value}</span><IconChevronDown size={13} className="shrink-0 text-muted" />
    </button>
    {open && <div role="listbox" className="popover-panel absolute right-0 top-full z-30 mt-1.5 max-h-64 w-[220px] overflow-y-auto p-1"
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        if (event.key === "Escape") {
          event.preventDefault(); event.stopPropagation(); setOpen(false);
          root.current?.querySelector("button")?.focus();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setIndex((current) => (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        }
      }}>
      {options.map((option, i) => <button key={option.value} ref={(element) => { optionRefs.current[i] = element; }}
        type="button" role="option" aria-selected={option.value === value}
        onFocus={() => setIndex(i)} onClick={() => { onChange(option.value); setOpen(false); root.current?.querySelector("button")?.focus(); }}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover focus:bg-hover focus:outline-none">
        <span className="min-w-0 flex-1 truncate">{option.label}</span>{option.value === value && <IconCheck size={13} className="shrink-0" />}
      </button>)}
    </div>}
  </div>;
}
