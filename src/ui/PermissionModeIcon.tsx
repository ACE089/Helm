import type { ReactNode } from "react";
import type { UiMode } from "../bridge";
import type { HarnessId } from "../harness";
import { msg } from "../locale";

export interface PermissionModeIconProps {
  mode: UiMode;
  size?: number;
  className?: string;
}

export interface PermissionModeMeta {
  value: UiMode;
  label: string;
  description: string;
  warn?: boolean;
}

export const PERMISSION_MODE_META: readonly PermissionModeMeta[] = [
  {
    value: "default",
    get label() {
      return msg("询问");
    },
    get description() {
      return msg("执行修改或命令前询问确认");
    },
  },
  {
    value: "auto",
    get label() {
      return msg("自动");
    },
    get description() {
      return msg("由官方安全分类器自动评估并放行常规操作");
    },
  },
  {
    value: "acceptEdits",
    get label() {
      return msg("自动编辑");
    },
    get description() {
      return msg("自动允许文件编辑，命令仍需确认");
    },
  },
  {
    value: "plan",
    get label() {
      return msg("计划");
    },
    get description() {
      return msg("仅只读分析与规划，不直接修改文件");
    },
  },
  {
    value: "bypass",
    get label() {
      return msg("全放行");
    },
    get description() {
      return msg("自动允许所有工具调用，请谨慎使用");
    },
    warn: true,
  },
];

export function permissionModeTone(mode: UiMode): string {
  if (mode === "bypass") return "text-warn";
  if (mode === "plan") return "text-blue";
  return "text-muted hover:text-ink";
}

const antigravityModeIcons: Record<string, UiMode> = {
  default: "default",
  "accept-edits": "acceptEdits",
  acceptEdits: "acceptEdits",
  auto: "auto",
  plan: "plan",
  bypass: "bypass",
  "bypass-permissions": "bypass",
};

const kimiModeIcons: Record<string, UiMode> = {
  default: "default",
  manual: "default",
  plan: "plan",
  yolo: "auto",
  auto: "bypass",
};

const codexModeIcons: Record<string, UiMode> = {
  ask: "default",
  review: "auto",
  full: "bypass",
  custom: "plan",
};

export function acpModePresentation(harness: HarnessId, value: string) {
  const icons = harness === "kimi" ? kimiModeIcons
    : harness === "antigravity" ? antigravityModeIcons
      : harness === "codex" ? codexModeIcons : undefined;
  if (!icons || !Object.hasOwn(icons, value)) return undefined;
  const icon = icons[value];
  const color = harness === "kimi" && value === "auto" ? "text-danger"
    : icon === "bypass" || (harness === "kimi" && value === "yolo") ? "text-warn"
      : icon === "plan" ? "text-blue" : undefined;
  return { icon, color };
}

const SHIELD_OUTLINE =
  "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z";

function ModeSvg({
  size = 16,
  className,
  children,
}: {
  size?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      {children}
    </svg>
  );
}

export function PermissionModeIcon({ mode, size = 16, className }: PermissionModeIconProps) {
  switch (mode) {
    case "default":
      // Raised hand: ask before running edits or commands
      return (
        <ModeSvg size={size} className={className}>
          <path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2" />
          <path d="M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2" />
          <path d="M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8" />
          <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
        </ModeSvg>
      );
    case "auto":
      // Shield with checkmark: official safety classifier auto-approves routine ops
      return (
        <ModeSvg size={size} className={className}>
          <path d={SHIELD_OUTLINE} />
          <path d="m9 12 2 2 4-4" />
        </ModeSvg>
      );
    case "acceptEdits":
      // Pen on line: auto-allow file edits, still ask for commands
      return (
        <ModeSvg size={size} className={className}>
          <path d="M12 20h9" />
          <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z" />
        </ModeSvg>
      );
    case "plan":
      // Clipboard checklist: read-only analysis and planning
      return (
        <ModeSvg size={size} className={className}>
          <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
          <path d="M12 11h4" />
          <path d="M12 16h4" />
          <path d="M8 11h.01" />
          <path d="M8 16h.01" />
        </ModeSvg>
      );
    case "bypass":
      // Shield with exclamation: allow all tool calls without confirmation
      return (
        <ModeSvg size={size} className={className}>
          <path d={SHIELD_OUTLINE} />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </ModeSvg>
      );
  }
}
