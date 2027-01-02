import { useId, type CSSProperties, type ReactNode } from "react";

import type { BuiltinHarnessId, HarnessId } from "../harness";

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
      strokeWidth={1.5}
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
      <path d="M9 3.25h6" />
      <path d="M10 3.25v5.25l-5.3 8.85a2.25 2.25 0 0 0 1.92 3.4h10.76a2.25 2.25 0 0 0 1.92-3.4L14 8.5V3.25" />
      <path d="M6.6 14.5h10.8" />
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

export const CODEX_PROMPT_PATH = "m8.5 10 3 3-3 3m5 0h3";
export const harnessPaths: Record<BuiltinHarnessId | "plugin", string> = {
  claude: CLAUDE_STARBURST_PATH,
  antigravity: ANTIGRAVITY_ARCH_PATH,
  codex: "M6.5 19.5a5 5 0 0 1-1.7-9.7A7.4 7.4 0 0 1 19 8.6a5.6 5.6 0 0 1-1 10.9Z",
  pi: "M3 9q1-3 4-3h14M9 6q0 10-3 14M16 6v11q0 4 5 1",
  kimi: "M5 4v16M6 14l10-10M10 10l9 10",
  opencode: "M8 7h8v10H8zM8 13h8",
  plugin: "M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v3",
};

export function HarnessIcon({ id, ...props }: IconProps & { id: HarnessId }) {
  switch (id) {
    case "pi": return <Svg {...props}><path d={harnessPaths.pi} /></Svg>;
    case "kimi": return <Svg {...props}><path strokeWidth="2.6" d={harnessPaths.kimi} /><circle cx="19" cy="5" r="1.7" stroke="none" fill="currentColor" /></Svg>;
    case "opencode": return <Svg {...props}><rect x="4" y="3" width="16" height="18" rx="2" /><path d={harnessPaths.opencode} /></Svg>;
    case "codex": return <IconHarnessCodex {...props} />;
    case "antigravity": return <IconHarnessAntigravity {...props} />;
    case "claude": return <IconHarnessClaude {...props} />;
    default: return <Svg {...props}><path d={harnessPaths.plugin} /></Svg>;
  }
}

export function IconHarnessCodex(props: IconProps) {
  return <Svg {...props}>
    <path d={harnessPaths.codex} />
    <path d={CODEX_PROMPT_PATH} />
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

export function IconCompose(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 4.25H7.75A3.5 3.5 0 0 0 4.25 7.75v8.5a3.5 3.5 0 0 0 3.5 3.5h8.5a3.5 3.5 0 0 0 3.5-3.5V12" />
      <path d="M17.5 3.85a1.5 1.5 0 0 1 2.12 2.12l-7.5 7.5-2.87.75.75-2.87 7.5-7.5Z" />
    </Svg>
  );
}

export function IconTasks(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m4.25 7.35 1.75 1.75 3.25-3.5" />
      <path d="M12.5 7.5h7.25" />
      <rect x="4.25" y="13.75" width="4.75" height="4.75" rx="1.35" />
      <path d="M12.5 16.15h7.25" />
    </Svg>
  );
}

export function IconUsage(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M19.65 14.75A8.25 8.25 0 1 1 9.25 4.35" />
      <path d="M13.25 3.5a7.25 7.25 0 0 1 7.25 7.25h-7.25V3.5Z" />
    </Svg>
  );
}

export function IconAutomation(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M11.5 19.25H6.5a3.25 3.25 0 0 1-3.25-3.25V7.5A3.25 3.25 0 0 1 6.5 4.25h11a3.25 3.25 0 0 1 3.25 3.25v3.25" />
      <path d="m7 8.25 2.5 2.25L7 12.75" />
      <path d="M11.5 10.5h4.75" />
      <path d="M7 15.75h3.25" />
      <path d="M14.75 14.35a.65.65 0 0 1 .98-.56l4.42 2.68a.65.65 0 0 1 0 1.12l-4.42 2.68a.65.65 0 0 1-.98-.56v-5.36Z" />
    </Svg>
  );
}

export function IconPause(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8.5 5.5v13M15.5 5.5v13" strokeWidth="3" />
    </Svg>
  );
}

export function IconPlay(props: IconProps) {
  return (
    <Svg {...props}>
      <path
        d="M7.25 5.65c0-.95 1.05-1.52 1.86-1.02l10.1 6.35c.77.48.77 1.56 0 2.04l-10.1 6.35c-.81.5-1.86-.07-1.86-1.02V5.65Z"
        fill="currentColor"
        stroke="none"
      />
    </Svg>
  );
}

export function IconAppearance(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.5a8.5 8.5 0 1 0 0 17h1.1a2.05 2.05 0 0 0 1.45-3.5 1.85 1.85 0 0 1 1.3-3.15h1.55a3.1 3.1 0 0 0 3.1-3.1A7.5 7.5 0 0 0 12 3.5Z" />
      <circle cx="8.4" cy="9.65" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="12.15" cy="7.65" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="15.75" cy="9.85" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="8.75" cy="14.1" r="0.85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconKeyboard(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="5.5" width="18" height="13" rx="2.75" />
      <circle cx="6.75" cy="9.85" r="0.72" fill="currentColor" stroke="none" />
      <circle cx="10.25" cy="9.85" r="0.72" fill="currentColor" stroke="none" />
      <circle cx="13.75" cy="9.85" r="0.72" fill="currentColor" stroke="none" />
      <circle cx="17.25" cy="9.85" r="0.72" fill="currentColor" stroke="none" />
      <circle cx="6.75" cy="14.35" r="0.72" fill="currentColor" stroke="none" />
      <path d="M9.75 14.35h4.5" />
      <circle cx="17.25" cy="14.35" r="0.72" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconGlass(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.35c2.05 2.45 6.4 6.85 6.4 10.65a6.4 6.4 0 1 1-12.8 0c0-3.8 4.35-8.2 6.4-10.65Z" />
      <path d="M9 14.15a3.1 3.1 0 0 0 2.95 2.95" />
    </Svg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5.25v13.5" />
      <path d="M5.25 12h13.5" />
    </Svg>
  );
}

export function IconPaperclip(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m19.75 10.95-8.5 8.5a5 5 0 0 1-7.07-7.07l8.7-8.7a3.35 3.35 0 1 1 4.74 4.74l-8.55 8.55a1.65 1.65 0 0 1-2.33-2.33l7.8-7.8" />
    </Svg>
  );
}

export function IconFile(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14.25 3h-7A2.75 2.75 0 0 0 4.5 5.75v12.5A2.75 2.75 0 0 0 7.25 21h9.5a2.75 2.75 0 0 0 2.75-2.75V8.25L14.25 3Z" />
      <path d="M14 3.25v3.5A1.75 1.75 0 0 0 15.75 8.5h3.5" />
    </Svg>
  );
}

export function IconImage(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <circle cx="9" cy="9" r="1.75" />
      <path d="M20.5 15.5 16 11a2 2 0 0 0-2.83 0l-8.42 8.42" />
    </Svg>
  );
}

export function IconVideo(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.75" y="5.75" width="12.75" height="12.5" rx="3" />
      <path d="m15.5 10.5 4.4-2.6a.9.9 0 0 1 1.35.78v6.64a.9.9 0 0 1-1.35.78l-4.4-2.6" />
    </Svg>
  );
}

export function IconAt(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3.5" />
      <path d="M15.5 8.5v4.25a2.625 2.625 0 0 0 5.25 0V12a8.75 8.75 0 1 0-3.5 7" />
    </Svg>
  );
}

export function IconTrash(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 6.5h16" />
      <path d="M9 6.5V4.75A1.75 1.75 0 0 1 10.75 3h2.5A1.75 1.75 0 0 1 15 4.75V6.5" />
      <path d="m18.25 6.5-.75 11.75a2.75 2.75 0 0 1-2.75 2.5h-5.5a2.75 2.75 0 0 1-2.75-2.5L5.75 6.5" />
      <path d="M10.25 11v5.25" />
      <path d="M13.75 11v5.25" />
    </Svg>
  );
}

export function IconQuote(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.75 11.5h-3.5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h1.5a2 2 0 0 1 2 2v4.25q0 4.75-4.25 5.75" />
      <path d="M19.75 11.5h-3.5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h1.5a2 2 0 0 1 2 2v4.25q0 4.75-4.25 5.75" />
    </Svg>
  );
}

export function IconCopy(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="12.5" height="12.5" x="8.25" y="8.25" rx="3" />
      <path d="M15.75 8.25v-2a3 3 0 0 0-3-3h-6.5a3 3 0 0 0-3 3v6.5a3 3 0 0 0 3 3h2" />
    </Svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.25" />
    </Svg>
  );
}

export function IconUndo(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.75 5.5 4.25 9l3.5 3.5" />
      <path d="M4.5 9h9.25a5 5 0 1 1 0 10H9.5" />
    </Svg>
  );
}

export function IconFork(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="7" cy="5.75" r="2.5" />
      <circle cx="17" cy="5.75" r="2.5" />
      <circle cx="12" cy="18.25" r="2.5" />
      <path d="M7 8.25v.75a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3v-.75" />
      <path d="M12 12v3.75" />
    </Svg>
  );
}

export function IconSend(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 18.75V5.25" />
      <path d="m6.25 11 5.75-5.75L17.75 11" />
    </Svg>
  );
}

export function IconStop(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="5.75" y="5.75" width="12.5" height="12.5" rx="3.25" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="10.75" cy="10.75" r="7.25" />
      <path d="m16 16 4.5 4.5" />
    </Svg>
  );
}

export function IconFolder(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 8a3 3 0 0 1 3-3h3.25c1 0 1.65.45 2.2 1.2l.65.85c.45.55.95.7 1.65.7H18a3 3 0 0 1 3 3v5.5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8Z" />
    </Svg>
  );
}

export function IconFolderPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 8a3 3 0 0 1 3-3h3.25c1 0 1.65.45 2.2 1.2l.65.85c.45.55.95.7 1.65.7H18a3 3 0 0 1 3 3v5.5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8Z" />
      <path d="M12 11v5" />
      <path d="M9.5 13.5h5" />
    </Svg>
  );
}

export function IconPin(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m14.25 4.25 5.5 5.5-3.25.5-3.25 5.5-5-5 5.5-3.25.5-3.25Z" />
      <path d="m10.75 13.25-6 6" />
    </Svg>
  );
}

export function IconTarget({ active, ...props }: IconProps & { active?: boolean }) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.75" />
      <circle cx="12" cy="12" r="3.25" fill={active ? "currentColor" : "none"} />
    </Svg>
  );
}

export function IconArchive(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="18.5" height="4.5" x="2.75" y="4" rx="1.75" />
      <path d="M4.5 8.5v8.25A3.25 3.25 0 0 0 7.75 20h8.5a3.25 3.25 0 0 0 3.25-3.25V8.5" />
      <path d="M9.75 12.75h4.5" />
    </Svg>
  );
}

export function IconSliders(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.75 7.75H6.5" />
      <path d="M11 7.75h9.25" />
      <circle cx="8.75" cy="7.75" r="2.25" />
      <path d="M3.75 16.25H13" />
      <path d="M17.5 16.25h2.75" />
      <circle cx="15.25" cy="16.25" r="2.25" />
    </Svg>
  );
}

export function IconChevronLeft(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m14.5 6.5-5.5 5.5 5.5 5.5" />
    </Svg>
  );
}

export function IconChevronRight(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m9.5 6.5 5.5 5.5-5.5 5.5" />
    </Svg>
  );
}

export function IconChevronDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />
    </Svg>
  );
}

export function IconChevronUp(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m6.5 14.5 5.5-5.5 5.5 5.5" />
    </Svg>
  );
}

export function IconChevronsUpDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m7.5 9.25 4.5-4.5 4.5 4.5" />
      <path d="m7.5 14.75 4.5 4.5 4.5-4.5" />
    </Svg>
  );
}

export function IconChevronsDownUp(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m7.5 4.75 4.5 4.5 4.5-4.5" />
      <path d="m7.5 19.25 4.5-4.5 4.5 4.5" />
    </Svg>
  );
}

export function IconSidebar(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="17.5" height="17.5" x="3.25" y="3.25" rx="4" />
      <path d="M9.25 3.5v17" />
    </Svg>
  );
}

export function IconSideChat(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20.5 13.75a3.5 3.5 0 0 1-3.5 3.5H8.5l-4.25 3a.5.5 0 0 1-.75-.43V7A3.5 3.5 0 0 1 7 3.5h10A3.5 3.5 0 0 1 20.5 7v6.75Z" />
      <path d="M8.25 8.75h7.5" />
      <path d="M8.25 12.25h4.75" />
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
      <path d="M10.25 6c.8 4.2 2.55 5.95 6.75 6.75-4.2.8-5.95 2.55-6.75 6.75-.8-4.2-2.55-5.95-6.75-6.75 4.2-.8 5.95-2.55 6.75-6.75Z" />
      <path d="M18.25 3.75v5" />
      <path d="M15.75 6.25h5" />
    </Svg>
  );
}

export function IconPuzzle(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.75 7.75h1.5a2.25 2.25 0 1 1 4 0h1.5a2.5 2.5 0 0 1 2.5 2.5v1.5a2.25 2.25 0 1 1 0 4v1.5a2.5 2.5 0 0 1-2.5 2.5h-7a2.5 2.5 0 0 1-2.5-2.5v-7a2.5 2.5 0 0 1 2.5-2.5Z" />
    </Svg>
  );
}

export function IconShieldQuestion(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.25 5 6.1a1.5 1.5 0 0 0-.95 1.4v4.4c0 4.55 3.1 7.5 7.4 8.9a1.75 1.75 0 0 0 1.1 0c4.3-1.4 7.4-4.35 7.4-8.9V7.5a1.5 1.5 0 0 0-.95-1.4L12 3.25Z" />
      <path d="M9.6 9.5a2.4 2.4 0 0 1 4.65.8c0 1.5-2.25 2-2.25 3.1" />
      <circle cx="12" cy="16.5" r="0.85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconSettings(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="2.85" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a1.9 1.9 0 0 1-2.68 2.68l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V20.8a1.9 1.9 0 0 1-3.8 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a1.9 1.9 0 0 1-2.68-2.68l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3.2a1.9 1.9 0 0 1 0-3.8h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a1.9 1.9 0 0 1 2.68-2.68l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3.2a1.9 1.9 0 0 1 3.8 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a1.9 1.9 0 0 1 2.68 2.68l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1h.31a1.9 1.9 0 0 1 0 3.8h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </Svg>
  );
}

export function IconX(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.5 6.5 17.5 17.5" />
      <path d="M17.5 6.5 6.5 17.5" />
    </Svg>
  );
}

export function IconMoreHorizontal(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="5.5" cy="12" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.15" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.78 11.28A8.25 8.25 0 0 1 19 7.63" />
      <path d="M19.1 3.75v4h-4" />
      <path d="M20.22 12.72A8.25 8.25 0 0 1 5 16.37" />
      <path d="M4.9 20.25v-4h4" />
    </Svg>
  );
}

export function IconArrowDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5.25v13.5" />
      <path d="m17.75 13-5.75 5.75L6.25 13" />
    </Svg>
  );
}

export function IconBarChart(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 19v-7" />
      <path d="M9.5 19V5" />
      <path d="M14.5 19v-9.5" />
      <path d="M19.5 19V8" />
    </Svg>
  );
}

export function IconGrid(props: IconProps) {
  return <Svg {...props}>
    <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
    <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
    <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
    <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
  </Svg>;
}

export function IconList(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="4.5" cy="6.5" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="12" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="17.5" r="0.9" fill="currentColor" stroke="none" />
      <path d="M9 6.5h11.25" />
      <path d="M9 12h11.25" />
      <path d="M9 17.5h11.25" />
    </Svg>
  );
}

export function IconWrapText(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.75 5.5h16.5" />
      <path d="M3.75 11.25h13a3.25 3.25 0 0 1 0 6.5h-3.5" />
      <path d="m15.75 15.25-2.5 2.5 2.5 2.5" />
      <path d="M3.75 17h5" />
    </Svg>
  );
}

export function IconLayers(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m12 3.75 8.25 4.25L12 12.25 3.75 8 12 3.75Z" />
      <path d="m3.75 12.25 8.25 4.25 8.25-4.25" />
      <path d="m3.75 16.5 8.25 4.25 8.25-4.25" />
    </Svg>
  );
}

export const IconEdit = IconCompose;

export function IconPencil(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M16.65 4.35a2.12 2.12 0 0 1 3 3L8.4 18.6l-4.15 1.15 1.15-4.15L16.65 4.35Z" />
      <path d="m14.25 6.75 3 3" />
    </Svg>
  );
}

export function IconClock(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.75" />
      <path d="M12 7.5v4.75l3.25 2" />
    </Svg>
  );
}

export function IconCheckCircle(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.75" />
      <path d="m8.75 12.25 2.25 2.25 4.5-4.75" />
    </Svg>
  );
}

export function IconAlertCircle(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.75" />
      <path d="M12 8.25v4.25" />
      <circle cx="12" cy="15.75" r="0.85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconFileDiff(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14.25 3h-7A2.75 2.75 0 0 0 4.5 5.75v12.5A2.75 2.75 0 0 0 7.25 21h9.5a2.75 2.75 0 0 0 2.75-2.75V8.25L14.25 3Z" />
      <path d="M14 3.25v3.5A1.75 1.75 0 0 0 15.75 8.5h3.5" />
      <path d="M9.75 12.25h4.5" />
      <path d="M12 10v4.5" />
      <path d="M9.75 17.5h4.5" />
    </Svg>
  );
}

export function IconGitBranch(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="6.5" cy="6" r="2.5" />
      <circle cx="17.5" cy="6" r="2.5" />
      <circle cx="6.5" cy="18" r="2.5" />
      <path d="M6.5 8.5v7" />
      <path d="M17.5 8.5a5.5 5.5 0 0 1-5.5 5.5H6.5" />
    </Svg>
  );
}

export function IconGitGraph(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="6.5" cy="5.5" r="2.5" />
      <circle cx="6.5" cy="18.5" r="2.5" />
      <circle cx="17.5" cy="6.5" r="2.5" />
      <path d="M6.5 8v8" />
      <path d="M17.5 9c0 5.25-11 1.75-11 7" />
    </Svg>
  );
}

export function IconDiagram(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="8.25" y="3.25" width="7.5" height="4.5" rx="1.5" />
      <rect x="3.25" y="16.25" width="6.5" height="4.5" rx="1.5" />
      <rect x="14.25" y="16.25" width="6.5" height="4.5" rx="1.5" />
      <path d="M12 7.75v4" />
      <path d="M6.5 16.25v-2.25a2.25 2.25 0 0 1 2.25-2.25h6.5a2.25 2.25 0 0 1 2.25 2.25v2.25" />
    </Svg>
  );
}

export function IconGitBranchPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="6.5" cy="6" r="2.5" />
      <circle cx="6.5" cy="18" r="2.5" />
      <path d="M6.5 8.5v7" />
      <path d="M17.5 3.5V9" />
      <path d="M14.75 6.25h5.5" />
      <path d="M17.5 9c0 5-11 2-11 6.5" />
    </Svg>
  );
}

export function IconGitCommit(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3.25" />
      <path d="M3 12h5.75" />
      <path d="M15.25 12H21" />
    </Svg>
  );
}

export function IconRotateCcw(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.75 12a8.25 8.25 0 1 0 2.4-5.85L4.25 8" />
      <path d="M4.25 4v4h4" />
    </Svg>
  );
}

export function IconCloud(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M17 18.5H7.25a4 4 0 0 1-.48-7.97 5.25 5.25 0 0 1 10.48.48A3.75 3.75 0 0 1 17 18.5Z" />
    </Svg>
  );
}

export function IconTerminal(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m4.75 7 5.5 5-5.5 5" />
      <path d="M12.25 17.5h7" />
    </Svg>
  );
}

export function IconPanelRight(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="17.5" height="17.5" x="3.25" y="3.25" rx="4" />
      <path d="M14.75 3.5v17" />
    </Svg>
  );
}

export function IconMaximize(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14.5 4.25h5.25V9.5" />
      <path d="M9.5 19.75H4.25V14.5" />
      <path d="M19.75 4.25 13.75 10.25" />
      <path d="M4.25 19.75 10.25 13.75" />
    </Svg>
  );
}

export function IconMinimize(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 14.25h5.25v5.25" />
      <path d="M19.5 9.75h-5.25V4.5" />
      <path d="M14.25 9.75 20 4" />
      <path d="m4 20 5.75-5.75" />
    </Svg>
  );
}

export function IconArrowLeft(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m11 17.75-5.75-5.75L11 6.25" />
      <path d="M18.75 12H5.25" />
    </Svg>
  );
}

export function IconArrowRight(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5.25 12h13.5" />
      <path d="m13 6.25 5.75 5.75L13 17.75" />
    </Svg>
  );
}

export function IconArrowLeftRight(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.5 16.5 3.5 12.5l4-4" />
      <path d="M3.5 12.5h17" />
      <path d="m16.5 7.5 4 4-4 4" />
    </Svg>
  );
}

export function IconArrowUpDown(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.5 19.25V4.75" />
      <path d="m4 8.25 3.5-3.5 3.5 3.5" />
      <path d="M16.5 4.75v14.5" />
      <path d="m13 15.75 3.5 3.5 3.5-3.5" />
    </Svg>
  );
}

export function IconArrowUp(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 18.75V5.25" />
      <path d="m6.25 11 5.75-5.75L17.75 11" />
    </Svg>
  );
}

export function IconMinus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5.25 12h13.5" />
    </Svg>
  );
}

export function IconColumns(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="17.5" height="17.5" x="3.25" y="3.25" rx="4" />
      <path d="M12 3.5v17" />
    </Svg>
  );
}

export function IconCloudDownload(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.96 16.53a4 4 0 0 1 1.81-7.25 5.25 5.25 0 0 1 10.48.48 3.75 3.75 0 0 1 1.9 6.81" />
      <path d="M12 12.25v7.5" />
      <path d="m8.75 16.5 3.25 3.25 3.25-3.25" />
    </Svg>
  );
}

export function IconCloudUpload(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.96 16.53a4 4 0 0 1 1.81-7.25 5.25 5.25 0 0 1 10.48.48 3.75 3.75 0 0 1 1.9 6.81" />
      <path d="M12 19.75v-7.5" />
      <path d="m8.75 15.5 3.25-3.25 3.25 3.25" />
    </Svg>
  );
}

export function IconSquare(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="17" height="17" x="3.5" y="3.5" rx="4" />
    </Svg>
  );
}

export function IconCheckSquare(props: IconProps) {
  return (
    <Svg {...props}>
      <rect width="17" height="17" x="3.5" y="3.5" rx="4" />
      <path d="m8.75 12.25 2.25 2.25 4.5-4.75" />
    </Svg>
  );
}

export function IconJumpToSource(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14.5 3.75h5.75V9.5" />
      <path d="M10.75 13.25 20.25 3.75" />
      <path d="M18.25 13.25v3a4 4 0 0 1-4 4h-6.5a4 4 0 0 1-4-4v-6.5a4 4 0 0 1 4-4h3" />
    </Svg>
  );
}

export function IconCircle(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.75" />
    </Svg>
  );
}

export function IconHistory(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.75 12a8.25 8.25 0 1 0 2.4-5.85L4.25 8" />
      <path d="M4.25 4v4h4" />
      <path d="M12 7.75v4.5l3 1.85" />
    </Svg>
  );
}

export function IconAlertTriangle(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10.22 4.55a2.05 2.05 0 0 1 3.56 0l6.65 11.75a2.05 2.05 0 0 1-1.78 3.05H5.35a2.05 2.05 0 0 1-1.78-3.05l6.65-11.75Z" />
      <path d="M12 9.5v3.75" />
      <circle cx="12" cy="16.25" r="0.85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconInfo(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11.25v4.5" />
      <circle cx="12" cy="8.25" r="0.85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconFolderTree(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M19.5 10.25a1.5 1.5 0 0 0 1.5-1.5V6.5A1.5 1.5 0 0 0 19.5 5h-2.4a1.2 1.2 0 0 1-.95-.47l-.6-.76a1.2 1.2 0 0 0-.95-.47H13a1.5 1.5 0 0 0-1.5 1.5v3.95a1.5 1.5 0 0 0 1.5 1.5h6.5Z" />
      <path d="M19.5 20.75a1.5 1.5 0 0 0 1.5-1.5V17a1.5 1.5 0 0 0-1.5-1.5h-2.4a1.2 1.2 0 0 1-.95-.47l-.6-.76a1.2 1.2 0 0 0-.95-.47H13a1.5 1.5 0 0 0-1.5 1.5v3.95a1.5 1.5 0 0 0 1.5 1.5h6.5Z" />
      <path d="M3.5 4.25v11.5a2 2 0 0 0 2 2h3" />
      <path d="M3.5 5.25a2 2 0 0 0 2 2h3" />
    </Svg>
  );
}

/** Monochrome block-matrix glyph for subagent tabs, launchers, and monochrome actions. */
export function IconSubagent(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="3.5" width="7.25" height="7.25" rx="2" />
      <rect x="13.5" y="3.5" width="7" height="17" rx="2.2" />
      <rect x="3.5" y="13.75" width="7.25" height="6.75" rx="2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

interface SubagentBlockPalette {
  main: string;
  highlight: string;
}

const SUBAGENT_BLOCK_PALETTES: readonly SubagentBlockPalette[] = [
  { main: "#4D8DFF", highlight: "#B3D1FF" },
  { main: "#F59E0B", highlight: "#FDE68A" },
  { main: "#F0529C", highlight: "#FFB8D9" },
  { main: "#9B6BFF", highlight: "#DFC9FF" },
  { main: "#18B981", highlight: "#8EF5CF" },
  { main: "#14B8D4", highlight: "#9CF0FC" },
  { main: "#FB6A55", highlight: "#FFC3B8" },
  { main: "#7C83FF", highlight: "#C9CEFF" },
];

function hashBotSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic accent color matching `SubagentAvatar` for parallel rail lanes. */
export function subagentAccentColor(seed: string): string {
  const hash = hashBotSeed(seed || "subagent");
  return SUBAGENT_BLOCK_PALETTES[hash % SUBAGENT_BLOCK_PALETTES.length].main;
}

const GRID4_CLAMP_ORDER: readonly (readonly [number, number])[] = [
  [1, 1], [1, 2], [2, 1], [2, 2],
  [0, 1], [0, 2], [1, 0], [2, 3],
  [3, 1], [3, 2], [2, 0], [1, 3],
  [0, 0], [0, 3], [3, 0], [3, 3],
];

function generateSubagentGrid4(hash: number): number[][] {
  const archetype = (hash >>> 3) % 4;
  const grid = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  let bits = (hash >>> 7) || 0x5a3c;

  if (archetype === 0) {
    // Bilateral mirror totem
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 2; c += 1) {
        const on = bits & 1;
        bits = (bits >>> 1) | ((bits & 1) << 15);
        grid[r][c] = on;
        grid[r][3 - c] = on;
      }
    }
    if (!grid[1][1] && !grid[2][1]) {
      grid[1][1] = 1;
      grid[1][2] = 1;
    }
  } else if (archetype === 1) {
    // 90-degree rotational pinwheel
    const coords: readonly (readonly [number, number])[] = [[0, 1], [1, 0], [1, 1], [0, 2]];
    coords.forEach(([r, c], idx) => {
      const on = idx === 2 ? 1 : ((bits >>> idx) & 1);
      if (on) {
        grid[r][c] = 1;
        grid[c][3 - r] = 1;
        grid[3 - r][3 - c] = 1;
        grid[3 - c][r] = 1;
      }
    });
    if (((bits >>> 5) & 1) === 0) {
      grid[1][1] = 1;
      grid[2][2] = 1;
      grid[1][2] = 0;
      grid[2][1] = 0;
    }
  } else if (archetype === 2) {
    // Diagonal chevron streamline
    const flip = (bits & 1) === 1;
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        const dc = flip ? 3 - c : c;
        if (r === dc || (Math.abs(r - dc) === 1 && ((bits >>> (r + c)) & 1) === 1)) {
          grid[r][c] = 1;
        }
      }
    }
  } else {
    // Central core + orbiting corner satellites
    grid[1][1] = 1;
    grid[1][2] = 1;
    grid[2][1] = 1;
    if (bits & 1) grid[2][2] = 1;
    const corners: readonly (readonly [number, number])[] = [
      [0, 0], [0, 3], [3, 0], [3, 3], [0, 2], [3, 1],
    ];
    corners.forEach(([r, c], idx) => {
      if ((bits >>> (idx + 1)) & 1) grid[r][c] = 1;
    });
  }

  if (grid[1][1] + grid[1][2] + grid[2][1] + grid[2][2] === 0) {
    grid[1][1] = 1;
    grid[2][2] = 1;
  }

  let count = 0;
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) count += grid[r][c];
  }
  for (const [r, c] of GRID4_CLAMP_ORDER) {
    if (count >= 7) break;
    if (!grid[r][c]) {
      grid[r][c] = 1;
      count += 1;
    }
  }
  for (let i = GRID4_CLAMP_ORDER.length - 1; i >= 0; i -= 1) {
    if (count <= 10) break;
    const [r, c] = GRID4_CLAMP_ORDER[i];
    if (grid[r][c]) {
      grid[r][c] = 0;
      count -= 1;
    }
  }
  return grid;
}

interface SubagentBlockRect {
  r: number;
  c: number;
  w: number;
  h: number;
}

function extractSubagentBlocks(grid: readonly (readonly number[])[], hash: number, allowMerge: boolean): SubagentBlockRect[] {
  const used = [
    [false, false, false, false],
    [false, false, false, false],
    [false, false, false, false],
    [false, false, false, false],
  ];
  const blocks: SubagentBlockRect[] = [];
  const preferHoriz = ((hash >>> 11) & 1) === 0;
  const allow2x2 = (hash >>> 12) % 3 === 0;

  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (!grid[r][c] || used[r][c]) continue;
      if (!allowMerge) {
        used[r][c] = true;
        blocks.push({ r, c, w: 1, h: 1 });
        continue;
      }
      if (
        allow2x2 &&
        blocks.length <= 1 &&
        r + 1 < 4 &&
        c + 1 < 4 &&
        grid[r][c + 1] &&
        grid[r + 1][c] &&
        grid[r + 1][c + 1] &&
        !used[r][c + 1] &&
        !used[r + 1][c] &&
        !used[r + 1][c + 1]
      ) {
        used[r][c] = true;
        used[r][c + 1] = true;
        used[r + 1][c] = true;
        used[r + 1][c + 1] = true;
        blocks.push({ r, c, w: 2, h: 2 });
        continue;
      }
      const canH = c + 1 < 4 && Boolean(grid[r][c + 1]) && !used[r][c + 1];
      const canV = r + 1 < 4 && Boolean(grid[r + 1][c]) && !used[r + 1][c];
      const keepDot = ((hash >>> (r * 4 + c)) & 3) === 0 && blocks.length > 0;
      if (!keepDot && preferHoriz && canH) {
        let w = 2;
        if (c + 2 < 4 && grid[r][c + 2] && !used[r][c + 2] && ((hash >>> 14) & 1)) {
          w = 3;
          used[r][c + 2] = true;
        }
        used[r][c] = true;
        used[r][c + 1] = true;
        blocks.push({ r, c, w, h: 1 });
      } else if (!keepDot && canV) {
        let h = 2;
        if (r + 2 < 4 && grid[r + 2][c] && !used[r + 2][c] && ((hash >>> 15) & 1)) {
          h = 3;
          used[r + 2][c] = true;
        }
        used[r][c] = true;
        used[r + 1][c] = true;
        blocks.push({ r, c, w: 1, h });
      } else if (!keepDot && canH) {
        used[r][c] = true;
        used[r][c + 1] = true;
        blocks.push({ r, c, w: 2, h: 1 });
      } else {
        used[r][c] = true;
        blocks.push({ r, c, w: 1, h: 1 });
      }
    }
  }
  return blocks;
}

function blockTwinkleDelayMs(block: SubagentBlockRect, mode: number): number {
  const cx = block.c + block.w / 2 - 2;
  const cy = block.r + block.h / 2 - 2;
  if (mode === 0) {
    // Radial outward pulse from center
    return Math.round(Math.hypot(cx, cy) * 180);
  }
  if (mode === 1) {
    // Diagonal sweep
    return Math.round((block.r + block.c) * 105);
  }
  // Clockwise sweep around center
  const angle = (Math.atan2(cy, cx) + Math.PI) / (2 * Math.PI);
  return Math.round(angle * 560);
}

/** Deterministic 4x4 geometric block avatar (randomly mixing fused blocks and dot matrices). */
export function SubagentAvatar({
  seed,
  size = 20,
  active = false,
  className,
}: IconProps & { seed: string; active?: boolean }) {
  const hash = hashBotSeed(seed || "subagent");
  const palette = SUBAGENT_BLOCK_PALETTES[hash % SUBAGENT_BLOCK_PALETTES.length];
  const allowMerge = ((hash >>> 5) & 1) === 1;
  const grid = generateSubagentGrid4(hash);
  const blocks = extractSubagentBlocks(grid, hash, allowMerge);

  const pad = 2.2;
  const gap = 1.5;
  const cell = (24 - pad * 2 - gap * 3) / 4;
  const roundGene = (hash >>> 9) % 3;
  const rx = cell * (roundGene === 0 ? 0.25 : roundGene === 1 ? 0.36 : 0.46);
  const showGhostGrid = ((hash >>> 16) & 1) === 1;
  const twinkleMode = (hash >>> 17) % 3;

  let highlightIdx = 0;
  let bestDist = 99;
  blocks.forEach((b, idx) => {
    const cx = b.c + b.w / 2 - 2;
    const cy = b.r + b.h / 2 - 2;
    const dist = cx * cx + cy * cy;
    if (dist < bestDist) {
      bestDist = dist;
      highlightIdx = idx;
    }
  });

  const ghostRects: ReactNode[] = [];
  if (showGhostGrid) {
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        if (!grid[r][c]) {
          const x = Number((pad + c * (cell + gap)).toFixed(2));
          const y = Number((pad + r * (cell + gap)).toFixed(2));
          ghostRects.push(
            <rect
              key={`g-${r}-${c}`}
              x={x}
              y={y}
              width={Number(cell.toFixed(2))}
              height={Number(cell.toFixed(2))}
              rx={Number((rx * 0.85).toFixed(2))}
              fill={palette.main}
              opacity={0.13}
            />,
          );
        }
      }
    }
  }

  return (
    <BrandSvg size={size} className={className}>
      {ghostRects}
      {blocks.map((b, idx) => {
        const x = Number((pad + b.c * (cell + gap)).toFixed(2));
        const y = Number((pad + b.r * (cell + gap)).toFixed(2));
        const w = Number((b.w * cell + (b.w - 1) * gap).toFixed(2));
        const h = Number((b.h * cell + (b.h - 1) * gap).toFixed(2));
        const isCoreHighlight = idx === highlightIdx && blocks.length > 2;
        const delayMs = active ? blockTwinkleDelayMs(b, twinkleMode) : 0;
        return (
          <rect
            key={`b-${b.r}-${b.c}`}
            x={x}
            y={y}
            width={w}
            height={h}
            rx={Number(rx.toFixed(2))}
            fill={isCoreHighlight ? palette.highlight : palette.main}
            className={active ? "subagent-block-active" : undefined}
            style={active ? ({ "--sub-delay": `${delayMs}ms` } as CSSProperties) : undefined}
          />
        );
      })}
    </BrandSvg>
  );
}
