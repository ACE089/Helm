import type { ReactNode } from "react";

export type AutomationTemplateKind = "verify" | "package" | "clean";

export interface AutomationTemplateIconProps {
  kind: AutomationTemplateKind;
  size?: number;
  className?: string;
}

function iconClassName(className?: string): string {
  if (!className) return "shrink-0";
  return className.split(/\s+/).includes("shrink-0") ? className : `shrink-0 ${className}`;
}

function TemplateSvg({
  size = 20,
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
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={iconClassName(className)}
    >
      {children}
    </svg>
  );
}

/**
 * Original macOS-native template icons for Helm automations.
 *
 * Uses a restrained two-tone structure: a shared neutral `currentColor` outline
 * paired with a subtle semantic tint (`--ok-soft`, `--blue-soft`, `--warn-soft`)
 * and focal accent (`--ok`, `--blue`, `--warn`) so all three symbols adapt
 * cleanly to light, dark, and translucent surfaces without backing plates.
 */
export function AutomationTemplateIcon({
  kind,
  size = 20,
  className,
}: AutomationTemplateIconProps) {
  switch (kind) {
    case "verify":
      // Optical inspection loupe with a verified checkmark: typecheck & test
      return (
        <TemplateSvg size={size} className={className}>
          <circle cx={10.5} cy={10.5} r={6.75} fill="var(--ok-soft)" stroke="none" />
          <g stroke="currentColor" opacity={0.85}>
            <circle cx={10.5} cy={10.5} r={6.75} />
            <path d="M15.4 15.4 19.85 19.85" strokeWidth={1.65} />
          </g>
          <path
            d="M7.55 10.65 9.6 12.7l4.05-4.15"
            stroke="var(--ok)"
            strokeWidth={1.65}
          />
        </TemplateSvg>
      );

    case "package":
      // Soft-cornered isometric bundle cube with a top seal ribbon: build & package
      return (
        <TemplateSvg size={size} className={className}>
          <path
            d="M4.81 7.93Q5.11 7.41 5.72 7.06L10.78 4.19Q12 3.5 13.22 4.19L18.28 7.06Q18.89 7.41 19.19 7.93L12 12Z"
            fill="var(--blue-soft)"
            stroke="none"
          />
          <g stroke="currentColor" opacity={0.85}>
            <path d="M10.78 4.19Q12 3.5 13.22 4.19L18.28 7.06Q19.5 7.75 19.5 9.15V14.85Q19.5 16.25 18.28 16.94L13.22 19.81Q12 20.5 10.78 19.81L5.72 16.94Q4.5 16.25 4.5 14.85V9.15Q4.5 7.75 5.72 7.06Z" />
            <path d="M4.85 7.95 12 12l7.15-4.05M12 12v8.15" />
          </g>
          <path
            d="M8.42 5.72 15.75 9.88V13"
            stroke="var(--blue)"
            strokeWidth={1.65}
          />
        </TemplateSvg>
      );

    case "clean":
      // Sweeping broom with bound waist and spotless glint: clean build cache
      return (
        <TemplateSvg size={size} className={className}>
          <path
            d="M10.35 9.15 14.85 13.15Q13.85 16.75 12.35 19.75Q7.9 18.95 4.35 16.65Q7.5 12.6 10.35 9.15Z"
            fill="var(--warn-soft)"
            stroke="none"
          />
          <g stroke="currentColor" opacity={0.85}>
            <path d="M18.6 4.45 14.6 8.92" strokeWidth={1.65} />
            <path d="M10.35 9.15Q16.4 6.9 14.85 13.15Q13.85 16.75 12.35 19.75Q7.9 18.95 4.35 16.65Q7.5 12.6 10.35 9.15Z" />
          </g>
          <path
            d="M10.48 9.27 14.72 13.03"
            stroke="var(--warn)"
            strokeWidth={1.65}
          />
          <path
            d="M6.89 17.87 8.65 15.55M9.56 18.9 11.05 16.35"
            stroke="var(--warn)"
          />
          <path
            d="M18.15 14.85C18.37 16.13 18.92 16.68 20.2 16.9C18.92 17.12 18.37 17.67 18.15 18.95C17.93 17.67 17.38 17.12 16.1 16.9C17.38 16.68 17.93 16.13 18.15 14.85Z"
            fill="var(--warn)"
            stroke="none"
          />
        </TemplateSvg>
      );
  }
}
