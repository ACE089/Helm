import { useId, type ReactNode } from "react";

import type { HarnessId } from "../harness";

export interface IconProps {
  className?: string;
  size?: number;
}

function iconClassName(className?: string): string {
  if (!className) return "shrink-0";
  return className.split(/\s+/).includes("shrink-0") ? className : `shrink-0 ${className}`;
}

function Svg({
  size = 16,
  className,
  children,
}: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClassName(className)}
    >
      {children}
    </svg>
  );
}

export function IconFlask(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 3h8M10 3v6L4 18a2 2 0 0 0 1.7 3h12.6a2 2 0 0 0 1.7-3l-6-9V3M7 14h10" />
    </Svg>
  );
}

/** Shared SVG wrapper for multi-color brand marks that must ignore `currentColor`. */
function BrandSvg({
  size = 16,
  className,
  children,
}: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={iconClassName(className)}
    >
      {children}
    </svg>
  );
}

const CLAUDE_STARBURST_PATH =
  "M 15.00 12.00 A 3.0 3.0 0 1 1 9.00 12.00 A 3.0 3.0 0 1 1 15.00 12.00 Z " +
  "M 10.56 10.27 L 6.90 3.89 A 0.86 0.86 0 0 1 8.44 3.11 L 11.45 9.81 Z " +
  "M 11.91 9.76 L 12.67 3.03 A 0.74 0.74 0 0 1 14.13 3.27 L 12.78 9.90 Z " +
  "M 13.10 10.03 L 17.61 4.48 A 0.86 0.86 0 0 1 18.89 5.63 L 13.84 10.70 Z " +
  "M 14.12 11.28 L 20.69 10.05 A 0.72 0.72 0 0 1 20.89 11.48 L 14.24 12.11 Z " +
  "M 14.23 12.16 L 20.76 13.60 A 0.72 0.72 0 0 1 20.39 14.99 L 14.02 12.98 Z " +
  "M 13.95 13.09 L 18.90 16.76 A 0.64 0.64 0 0 1 18.09 17.76 L 13.47 13.68 Z " +
  "M 13.37 13.78 L 16.73 19.97 A 0.76 0.76 0 0 1 15.37 20.64 L 12.56 14.17 Z " +
  "M 12.26 14.23 L 11.93 21.47 A 0.76 0.76 0 0 1 10.42 21.34 L 11.36 14.15 Z " +
  "M 11.22 14.11 L 7.67 20.40 A 0.78 0.78 0 0 1 6.35 19.58 L 10.44 13.62 Z " +
  "M 10.42 13.60 L 4.90 17.68 A 0.74 0.74 0 0 1 4.08 16.45 L 9.93 12.87 Z " +
  "M 9.81 12.50 L 2.60 12.94 A 0.78 0.78 0 0 1 2.57 11.38 L 9.79 11.58 Z " +
  "M 9.88 11.24 L 3.60 7.70 A 0.80 0.80 0 0 1 4.45 6.34 L 10.39 10.43 Z";

const ANTIGRAVITY_ARCH_PATH =
  "M 12 4.5 " +
  "C 14.3 4.5 15.6 8.1 17.0 12.1 " +
  "C 17.9 14.6 18.9 16.5 19.7 17.5 " +
  "C 20.1 18.0 19.7 18.8 18.9 18.8 " +
  "C 18.0 18.8 17.2 18.2 16.5 17.2 " +
  "C 15.1 15.1 13.7 12.2 12 12.2 " +
  "C 10.3 12.2 8.9 15.1 7.5 17.2 " +
  "C 6.8 18.2 6.0 18.8 5.1 18.8 " +
  "C 4.3 18.8 3.9 18.0 4.3 17.5 " +
  "C 5.1 16.5 6.1 14.6 7.0 12.1 " +
  "C 8.4 8.1 9.7 4.5 12 4.5 Z";

export function HarnessIcon({ id, ...props }: IconProps & { id: HarnessId }) {
  switch (id) {
    case "pi": return <Svg {...props}><path d="M3 9q1-3 4-3h14M9 6q0 10-3 14M16 6v11q0 4 5 1" /></Svg>;
    case "kimi": return <Svg {...props}><path strokeWidth="2.6" d="M5 4v16M6 14l10-10M10 10l9 10" /><circle cx="19" cy="5" r="1.7" stroke="none" fill="currentColor" /></Svg>;
    case "opencode": return <Svg {...props}><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 7h8v10H8zM8 13h8" /></Svg>;
    case "codex": return <IconHarnessCodex {...props} />;
    case "antigravity": return <IconHarnessAntigravity {...props} />;
    case "claude": return <IconHarnessClaude {...props} />;
    default: return <Svg {...props}><path d="M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v3" /></Svg>;
  }
}

export function IconHarnessCodex(props: IconProps) {
  return <Svg {...props}>
    <path d="M6.5 19.5a5 5 0 0 1-1.7-9.7A7.4 7.4 0 0 1 19 8.6a5.6 5.6 0 0 1-1 10.9Z" />
    <path d="m8.5 10 3 3-3 3m5 0h3" />
  </Svg>;
}

export function IconHarnessClaude(props: IconProps) {
  return (
    <BrandSvg {...props}>
      <path fill="#D97757" d={CLAUDE_STARBURST_PATH} />
    </BrandSvg>
  );
}

export function IconHarnessAntigravity(props: IconProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "") || "icon";
  const clipId = `agy-arch-${uid}`;
  const baseId = `agy-base-${uid}`;
  const greenId = `agy-green-${uid}`;
  const warmId = `agy-warm-${uid}`;
  const goldId = `agy-gold-${uid}`;

  return (
    <BrandSvg {...props}>
      <defs>
        <clipPath id={clipId}>
          <path d={ANTIGRAVITY_ARCH_PATH} />
        </clipPath>
        <linearGradient id={baseId} x1="12" y1="4.5" x2="12" y2="18.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4B92F7" />
          <stop offset="65%" stopColor="#4B95FA" />
          <stop offset="100%" stopColor="#6EB3FF" />
        </linearGradient>
        <radialGradient id={greenId} cx="8.6" cy="8.1" r="6.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#A4DC5D" />
          <stop offset="45%" stopColor="#4AC2A3" stopOpacity={0.9} />
          <stop offset="80%" stopColor="#4998F6" stopOpacity={0.2} />
          <stop offset="100%" stopColor="#4A94F8" stopOpacity={0} />
        </radialGradient>
        <radialGradient id={warmId} cx="13.8" cy="6.6" r="6.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8614B" />
          <stop offset="42%" stopColor="#F26F63" stopOpacity={0.9} />
          <stop offset="72%" stopColor="#9A83DC" stopOpacity={0.4} />
          <stop offset="100%" stopColor="#4B95FA" stopOpacity={0} />
        </radialGradient>
        <radialGradient id={goldId} cx="11.5" cy="5.0" r="3.6" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFC74E" />
          <stop offset="50%" stopColor="#FFB245" stopOpacity={0.75} />
          <stop offset="100%" stopColor="#FF9A47" stopOpacity={0} />
        </radialGradient>
      </defs>
      <g transform="translate(12 12) scale(1.24) translate(-12 -11.65)">
        <g clipPath={`url(#${clipId})`}>
          <rect x={3} y={4} width={18} height={16} fill={`url(#${baseId})`} />
          <circle cx={8.6} cy={8.1} r={6.5} fill={`url(#${greenId})`} />
          <circle cx={13.8} cy={6.6} r={6.4} fill={`url(#${warmId})`} />
          <circle cx={11.5} cy={5.0} r={3.6} fill={`url(#${goldId})`} />
        </g>
      </g>
    </BrandSvg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Svg>
  );
}

export function IconPaperclip(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </Svg>
  );
}

export function IconFile(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </Svg>
  );
}

export function IconImage(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </Svg>
  );
}

export function IconVideo(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" />
      <rect x="2" y="6" width="14" height="12" rx="2" />
    </Svg>
  );
}

export function IconAt(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </Svg>
  );
}

export function IconTrash(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
      <line x1="10" x2="10" y1="11" y2="17" />
      <line x1="14" x2="14" y1="11" y2="17" />
    </Svg>
  );
}

export function IconQuote(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
      <path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
    </Svg>
  );
}

export function IconCopy(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </Svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  );
}

export function IconUndo(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
    </Svg>
  );
}

export function IconFork(props: IconProps) {
  return (
    <Svg {...props}>
      <line x1="6" x2="6" y1="3" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </Svg>
  );
}

export function IconSend(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </Svg>
  );
}

export function IconStop(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </Svg>
  );
}

export function IconFolder(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </Svg>
  );
}

export function IconFolderPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 10v6" />
      <path d="M9 13h6" />
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </Svg>
  );
}

export function IconPin(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </Svg>
  );
}

export function IconTarget({ active, ...props }: IconProps & { active?: boolean }) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="3.5" fill={active ? "currentColor" : "none"} />
    </Svg>
  );
}

export function IconArchive(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </Svg>
  );
}

export function IconSliders(props: IconProps) {
  return (
    <Svg {...props}>
      <line x1="21" x2="14" y1="4" y2="4" />
      <line x1="10" x2="3" y1="4" y2="4" />
      <line x1="21" x2="12" y1="12" y2="12" />
      <line x1="8" x2="3" y1="12" y2="12" />
      <line x1="21" x2="16" y1="20" y2="20" />
      <line x1="12" x2="3" y1="20" y2="20" />
      <line x1="14" x2="14" y1="2" y2="6" />
      <line x1="8" x2="8" y1="10" y2="14" />
      <line x1="16" x2="16" y1="18" y2="22" />
    </Svg>
  );
}

export function IconChevronRight(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m9 18 6-6-6-6" />
    </Svg>
  );
}

export function IconChevronDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  );
}

export function IconChevronUp(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m18 15-6-6-6 6" />
    </Svg>
  );
}

export function IconChevronsUpDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m7 15 5 5 5-5" />
      <path d="m7 9 5-5 5 5" />
    </Svg>
  );
}

export function IconChevronsDownUp(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m7 20 5-5 5 5" />
      <path d="m7 4 5 5 5-5" />
    </Svg>
  );
}

export function IconSidebar(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M9 3v18" />
    </Svg>
  );
}

export function IconSideChat(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      <path d="M8 9h8" />
      <path d="M8 13h5" />
    </Svg>
  );
}

export function IconRouter(props: IconProps) {
  return (
    <BrandSvg {...props}>
      <path
        fill="currentColor"
        d="M5.6 3.7h7.7a1.3 1.3 0 0 1 1.3 1.3v4.2a1.3 1.3 0 0 1-1.3 1.3H4.2a2 2 0 0 1-2-2V7.1a3.4 3.4 0 0 1 3.4-3.4Z"
      />
      <path
        fill="currentColor"
        opacity={0.38}
        d="M18.1 3.7h.3a3.4 3.4 0 0 1 3.4 3.4v1.4a2 2 0 0 1-2 2h-1.7a1.3 1.3 0 0 1-1.3-1.3V5a1.3 1.3 0 0 1 1.3-1.3Z"
      />
      <path
        fill="currentColor"
        opacity={0.38}
        d="M4.2 13.5h1.7a1.3 1.3 0 0 1 1.3 1.3V19a1.3 1.3 0 0 1-1.3 1.3h-.3a3.4 3.4 0 0 1-3.4-3.4v-1.4a2 2 0 0 1 2-2Z"
      />
      <path
        fill="currentColor"
        d="M10.7 13.5h9.1a2 2 0 0 1 2 2v1.4a3.4 3.4 0 0 1-3.4 3.4h-7.7a1.3 1.3 0 0 1-1.3-1.3v-4.2a1.3 1.3 0 0 1 1.3-1.3Z"
      />
    </BrandSvg>
  );
}

export function IconSparkles(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
      <path d="M20 3v4" />
      <path d="M22 5h-4" />
      <path d="M4 17v2" />
      <path d="M5 18H3" />
    </Svg>
  );
}

export function IconPuzzle(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" />
    </Svg>
  );
}

export function IconShieldQuestion(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </Svg>
  );
}

export function IconSettings(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  );
}

export function IconX(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Svg>
  );
}

export function IconMoreHorizontal(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="5" cy="12" r="1" fill="currentColor" />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
      <circle cx="19" cy="12" r="1" fill="currentColor" />
    </Svg>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </Svg>
  );
}

export function IconArrowDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14" />
      <path d="m19 12-7 7-7-7" />
    </Svg>
  );
}

export function IconBarChart(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 19V9M9 19V4M14 19v-7M19 19V7" />
    </Svg>
  );
}

export function IconList(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
      <path d="M3 6h.01" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M8 6h13" />
    </Svg>
  );
}

export function IconWrapText(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h18" />
      <path d="M3 11h14a4 4 0 0 1 0 8h-4" />
      <path d="m16 16-3 3 3 3" />
      <path d="M3 16h5" />
    </Svg>
  );
}

export function IconLayers(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
      <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
      <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
    </Svg>
  );
}

export function IconEdit(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
    </Svg>
  );
}

export function IconPencil(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
      <path d="m15 5 4 4" />
    </Svg>
  );
}

export function IconClock(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </Svg>
  );
}

export function IconCheckCircle(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </Svg>
  );
}

export function IconAlertCircle(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" x2="12" y1="8" y2="12" />
      <line x1="12" x2="12.01" y1="16" y2="16" />
    </Svg>
  );
}

export function IconFileDiff(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M9 12h6" />
      <path d="M12 9v6" />
      <path d="M9 18h6" />
    </Svg>
  );
}

export function IconGitBranch(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M6 9v6" />
      <path d="M18 9a6 6 0 0 1-6 6H6" />
    </Svg>
  );
}

export function IconGitGraph(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="5" r="2.6" />
      <circle cx="6" cy="19" r="2.6" />
      <circle cx="18" cy="6" r="2.6" />
      <path d="M6 8v8" />
      <path d="M18 9C18 15 6 10 6 16" />
    </Svg>
  );
}

export function IconGitBranchPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="6" r="2.6" />
      <circle cx="6" cy="18" r="2.6" />
      <path d="M6 8.6v6.8" />
      <path d="M18 3v6" />
      <path d="M15 6h6" />
      <path d="M18 9C18 15 6 10 6 15.4" />
    </Svg>
  );
}

export function IconGitCommit(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M2.5 12h6.3" />
      <path d="M15.2 12h6.3" />
    </Svg>
  );
}

export function IconRotateCcw(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </Svg>
  );
}

export function IconCloud(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </Svg>
  );
}

export function IconTerminal(props: IconProps) {
  return (
    <Svg {...props}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" x2="20" y1="19" y2="19" />
    </Svg>
  );
}

export function IconPanelRight(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M15 3v18" />
    </Svg>
  );
}

export function IconMaximize(props: IconProps) {
  return (
    <Svg {...props}>
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" x2="14" y1="3" y2="10" />
      <line x1="3" x2="10" y1="21" y2="14" />
    </Svg>
  );
}

export function IconMinimize(props: IconProps) {
  return (
    <Svg {...props}>
      <polyline points="4 14 10 14 10 20" />
      <polyline points="20 10 14 10 14 4" />
      <line x1="14" x2="21" y1="10" y2="3" />
      <line x1="3" x2="10" y1="21" y2="14" />
    </Svg>
  );
}

export function IconArrowLeft(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </Svg>
  );
}

export function IconArrowRight(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </Svg>
  );
}

export function IconArrowUp(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </Svg>
  );
}

export function IconMinus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5 12h14" />
    </Svg>
  );
}

export function IconColumns(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M12 3v18" />
    </Svg>
  );
}

export function IconCloudDownload(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 13v8l-4-4" />
      <path d="m12 21 4-4" />
      <path d="M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284" />
    </Svg>
  );
}

export function IconCloudUpload(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 13v8" />
      <path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242" />
      <path d="m8 17 4-4 4 4" />
    </Svg>
  );
}

export function IconSquare(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
    </Svg>
  );
}

export function IconCheckSquare(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="m9 12 2 2 4-4" />
    </Svg>
  );
}

export function IconJumpToSource(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </Svg>
  );
}

export function IconCircle(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
    </Svg>
  );
}

export function IconHistory(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l4 2" />
    </Svg>
  );
}

export function IconAlertTriangle(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <line x1="12" x2="12" y1="9" y2="13" />
      <line x1="12" x2="12.01" y1="17" y2="17" />
    </Svg>
  );
}

export function IconFolderTree(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z" />
      <path d="M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z" />
      <path d="M3 5a2 2 0 0 0 2 2h3" />
      <path d="M3 3v13a2 2 0 0 0 2 2h3" />
    </Svg>
  );
}

/** Monochrome cute robot icon for tabs, launchers, and monochrome actions. */
export function IconSubagent(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 4.8V7" />
      <circle cx="12" cy="3.4" r="1.35" />
      <rect x="4.5" y="7" width="15" height="12.5" rx="4.8" />
      <path d="M2.5 11.75v3" />
      <path d="M21.5 11.75v3" />
      <circle cx="9.25" cy="12.6" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="14.75" cy="12.6" r="1.25" fill="currentColor" stroke="none" />
      <path d="M9.6 15.9c.7.7 1.5 1.05 2.4 1.05s1.7-.35 2.4-1.05" />
    </Svg>
  );
}

interface SubagentBotPalette {
  top: string;
  bottom: string;
  visor: string;
  eye: string;
  cheek: string;
  accent: string;
}

const SUBAGENT_BOT_PALETTES: readonly SubagentBotPalette[] = [
  {
    top: "#74C0FC",
    bottom: "#3B82F6",
    visor: "#13223B",
    eye: "#BAE6FD",
    cheek: "#FDA4AF",
    accent: "#60A5FA",
  },
  {
    top: "#FDA4AF",
    bottom: "#F472B6",
    visor: "#2E1626",
    eye: "#FEF08A",
    cheek: "#FBCFE8",
    accent: "#FB7185",
  },
  {
    top: "#C4B5FD",
    bottom: "#8B5CF6",
    visor: "#1D1736",
    eye: "#E9D5FF",
    cheek: "#F9A8D4",
    accent: "#A78BFA",
  },
  {
    top: "#6EE7B7",
    bottom: "#10B981",
    visor: "#102A23",
    eye: "#A7F3D0",
    cheek: "#FDA4AF",
    accent: "#34D399",
  },
  {
    top: "#FDE047",
    bottom: "#F59E0B",
    visor: "#2D1E0D",
    eye: "#FEF9C3",
    cheek: "#FCA5A5",
    accent: "#FBBF24",
  },
  {
    top: "#F9A8D4",
    bottom: "#EC4899",
    visor: "#301424",
    eye: "#FCE7F3",
    cheek: "#FDE68A",
    accent: "#F472B6",
  },
];

function hashBotSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Colorful deterministic cute robot avatar per subagent. */
export function SubagentAvatar({
  seed,
  size = 20,
  active = false,
  className,
}: IconProps & { seed: string; active?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "") || "bot";
  const hash = hashBotSeed(seed || "subagent");
  const palette = SUBAGENT_BOT_PALETTES[hash % SUBAGENT_BOT_PALETTES.length];
  const variant = Math.floor(hash / 7) % 3;
  const gradId = `sub-bot-${uid}`;
  const bobbleCx = variant === 1 ? 14.5 : 12;

  return (
    <BrandSvg size={size} className={className}>
      <defs>
        <linearGradient id={gradId} x1="12" y1="5.5" x2="12" y2="21.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={palette.top} />
          <stop offset="100%" stopColor={palette.bottom} />
        </linearGradient>
      </defs>

      {/* Cute antenna */}
      {variant === 2 ? (
        <>
          <path
            d="M12 6.8 C12 4.8 10.1 3.6 8.5 3.6"
            stroke={palette.bottom}
            strokeWidth={1.6}
            strokeLinecap="round"
            fill="none"
          />
          <path
            d="M12 6.8 C12 4.8 13.9 3.6 15.5 3.6"
            stroke={palette.bottom}
            strokeWidth={1.6}
            strokeLinecap="round"
            fill="none"
          />
          {active && (
            <>
              <circle cx={8.5} cy={3.6} r={2.3} fill={palette.top} opacity={0.4} />
              <circle cx={15.5} cy={3.6} r={2.3} fill={palette.top} opacity={0.4} />
            </>
          )}
          <circle cx={8.5} cy={3.6} r={1.3} fill={palette.top} />
          <circle cx={15.5} cy={3.6} r={1.3} fill={palette.top} />
        </>
      ) : (
        <>
          <path
            d={variant === 1 ? "M12.2 6.8 Q13.2 4.8 14.5 3.3" : "M12 6.8 V3.3"}
            stroke={palette.bottom}
            strokeWidth={1.7}
            strokeLinecap="round"
            fill="none"
          />
          {active && <circle cx={bobbleCx} cy={3.1} r={2.7} fill={palette.top} opacity={0.42} />}
          <circle cx={bobbleCx} cy={3.1} r={1.6} fill={palette.top} />
          <circle cx={bobbleCx - 0.45} cy={2.65} r={0.5} fill="#FFFFFF" opacity={0.85} />
        </>
      )}

      {/* Side ear-nubs */}
      <rect x={1.7} y={11.1} width={2.3} height={5.2} rx={1.15} fill={palette.bottom} />
      <rect x={20} y={11.1} width={2.3} height={5.2} rx={1.15} fill={palette.bottom} />

      {/* Pill-rounded robot head */}
      <rect x={3.5} y={6.5} width={17} height={14.5} rx={5.6} fill={`url(#${gradId})`} />

      {/* Top subtle highlight sheen */}
      <path
        d="M7.5 8.1 H16.5"
        stroke="#FFFFFF"
        strokeOpacity={0.38}
        strokeWidth={1.15}
        strokeLinecap="round"
      />

      {/* Dark visor faceplate */}
      <rect x={5.4} y={9.6} width={13.2} height={8.8} rx={3.8} fill={palette.visor} />

      {/* Rosy cheeks */}
      <ellipse cx={7.2} cy={15.4} rx={1.05} ry={0.62} fill={palette.cheek} opacity={0.75} />
      <ellipse cx={16.8} cy={15.4} rx={1.05} ry={0.62} fill={palette.cheek} opacity={0.75} />

      {/* Expressive eyes & mouth */}
      {variant === 1 ? (
        <>
          <path
            d="M7.7 13.7 C8.25 12.4 9.55 12.4 10.1 13.7"
            stroke={palette.eye}
            strokeWidth={1.5}
            strokeLinecap="round"
            fill="none"
          />
          <path
            d="M13.9 13.7 C14.45 12.4 15.75 12.4 16.3 13.7"
            stroke={palette.eye}
            strokeWidth={1.5}
            strokeLinecap="round"
            fill="none"
          />
          <path
            d="M10.1 15.8 Q12 17.5 13.9 15.8"
            stroke={palette.eye}
            strokeWidth={1.35}
            strokeLinecap="round"
            fill="none"
          />
        </>
      ) : variant === 2 ? (
        <>
          <ellipse cx={9.1} cy={13.4} rx={1.3} ry={1.65} fill={palette.eye} />
          <ellipse cx={14.9} cy={13.4} rx={1.3} ry={1.65} fill={palette.eye} />
          <circle cx={9.5} cy={12.8} r={0.55} fill="#FFFFFF" />
          <circle cx={15.3} cy={12.8} r={0.55} fill="#FFFFFF" />
          <path
            d="M10.2 16 Q11.1 16.9 12 16 Q12.9 16.9 13.8 16"
            stroke={palette.eye}
            strokeWidth={1.2}
            strokeLinecap="round"
            fill="none"
          />
        </>
      ) : (
        <>
          <circle cx={9.1} cy={13.5} r={1.5} fill={palette.eye} />
          <circle cx={14.9} cy={13.5} r={1.5} fill={palette.eye} />
          <circle cx={9.55} cy={12.95} r={0.55} fill="#FFFFFF" />
          <circle cx={15.35} cy={12.95} r={0.55} fill="#FFFFFF" />
          <path
            d="M10.2 15.9 Q12 17.2 13.8 15.9"
            stroke={palette.eye}
            strokeWidth={1.25}
            strokeLinecap="round"
            fill="none"
          />
        </>
      )}
    </BrandSvg>
  );
}
