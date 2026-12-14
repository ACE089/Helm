import { useId } from "react";

import { t } from "../locale";

const HELM_SPOKE_ANGLES = [0, 60, 120, 180, 240, 300] as const;

function greetingForHour(hour: number): string {
  if (hour >= 5 && hour <= 11) return t("greetingMorning");
  if (hour >= 12 && hour <= 17) return t("greetingAfternoon");
  if (hour >= 18 && hour <= 22) return t("greetingEvening");
  return t("greetingNight");
}

function HelmMark() {
  const gradId = useId();
  const fill = `url(#${gradId})`;

  return (
    <svg
      width={50}
      height={50}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className="text-ink"
    >
      <defs>
        <linearGradient
          id={gradId}
          gradientUnits="userSpaceOnUse"
          x1="32"
          y1="4"
          x2="32"
          y2="60"
        >
          <stop offset="0%" stopColor="currentColor" stopOpacity={0.3} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={0.07} />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="18" stroke={fill} strokeWidth="3.4" />
      <circle cx="32" cy="32" r="5.2" fill={fill} />
      {HELM_SPOKE_ANGLES.map((deg) => (
        <g key={deg} transform={`rotate(${deg} 32 32)`}>
          <rect x="30.3" y="16" width="3.4" height="10.2" fill={fill} />
          <rect x="30.3" y="4.2" width="3.4" height="7.8" rx="1.2" fill={fill} />
        </g>
      ))}
    </svg>
  );
}

export function WelcomeGreeting() {
  return (
    <div className="welcome-greeting flex flex-col items-center gap-5 px-5 text-center select-none">
      <HelmMark />
      <h1 className="font-normal leading-[1.35] tracking-[-0.015em] text-ink">
        {greetingForHour(new Date().getHours())}
      </h1>
    </div>
  );
}
