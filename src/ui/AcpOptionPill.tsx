import type { AcpConfigOption } from "../bridge/types";
import { ACP_TURBO_MODE, KIMI_MODE_ORDER, acpOptionLabel, acpOptionValueDescription, acpOptionValueLabel, type HarnessId } from "../harness";
import { msg } from "../locale";
import { PillMenu, PILL_TRIGGER_CLASS, type PillOption } from "./PillMenu";
import { PermissionModeIcon, acpModePresentation } from "./PermissionModeIcon";

export function AcpOptionPill({
  harness,
  option,
  value,
  onChange,
  includeTurbo = false,
  allowFollowCli = false,
  followingCli = false,
  disabled = false,
  busy = false,
  title,
}: {
  harness: HarnessId;
  option: AcpConfigOption;
  value: string;
  onChange: (value: string) => void;
  includeTurbo?: boolean;
  allowFollowCli?: boolean;
  followingCli?: boolean;
  disabled?: boolean;
  busy?: boolean;
  title?: string;
}) {
  const category = option.category ?? option.id;
  const isModeOption = category === "mode";
  const rawItems =
    isModeOption &&
    includeTurbo &&
    !option.options.some((item) => item.value === ACP_TURBO_MODE)
      ? [...option.options, { value: ACP_TURBO_MODE, name: msg("全放行") }]
      : option.options;
  const sortedItems = isModeOption && harness === "kimi"
    ? [
        ...KIMI_MODE_ORDER.flatMap((mode) => rawItems.filter((item) => (item.value === "manual" ? "default" : item.value) === mode)),
        ...rawItems.filter((item) => item.value !== "manual" && !KIMI_MODE_ORDER.includes(item.value)),
      ]
    : rawItems;
  const options: PillOption[] = sortedItems.map((item) => {
    const presentation = isModeOption ? acpModePresentation(harness, item.value) : undefined;
    return {
      value: item.value,
      label: acpOptionValueLabel(option, item.value, harness),
      description: acpOptionValueDescription(option, item.value, harness),
      ...(presentation ? { icon: <PermissionModeIcon mode={presentation.icon} size={16} />, color: presentation.color } : {}),
    };
  });
  if (allowFollowCli) {
    options.push({
      value: "",
      label: msg("跟随 CLI"),
      description: option.currentValue ? acpOptionValueLabel(option, option.currentValue, harness) : undefined,
    });
  }
  const presentation = isModeOption ? acpModePresentation(harness, value) : undefined;
  const label = acpOptionValueLabel(option, value, harness);
  const optionLabel = acpOptionLabel(option, harness);
  return (
    <PillMenu
      icon={
        busy ? (
          <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
        ) : presentation ? (
          <PermissionModeIcon mode={presentation.icon} size={14} />
        ) : undefined
      }
      label={label}
      value={followingCli ? "" : value}
      options={options}
      disabled={disabled || busy}
      title={title ?? (isModeOption ? (acpOptionValueDescription(option, value, harness) ?? optionLabel) : undefined)}
      ariaLabel={isModeOption && harness === "opencode" ? `${optionLabel} · ${label}` : undefined}
      triggerClassName={
        isModeOption
          ? `${PILL_TRIGGER_CLASS} min-w-0 max-w-[120px] whitespace-nowrap transition-colors hover:bg-hover ${presentation?.color ?? "text-muted hover:text-ink"}`
          : undefined
      }
      onChange={onChange}
    />
  );
}
