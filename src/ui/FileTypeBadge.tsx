import type { ReactNode } from "react";
import { IconFile } from "./Icons";

export interface FileTypeBadgeProps {
  fileName: string;
  /** Compact inline mode for Markdown clickable file links. */
  inline?: boolean;
  className?: string;
}

function SvgIcon({
  size,
  className,
  children,
}: {
  size: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      {children}
    </svg>
  );
}

function ReactAtomIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      <ellipse cx="12" cy="12" rx="9.8" ry="4.1" stroke="currentColor" strokeWidth="1.7" />
      <ellipse
        cx="12"
        cy="12"
        rx="9.8"
        ry="4.1"
        stroke="currentColor"
        strokeWidth="1.7"
        transform="rotate(60 12 12)"
      />
      <ellipse
        cx="12"
        cy="12"
        rx="9.8"
        ry="4.1"
        stroke="currentColor"
        strokeWidth="1.7"
        transform="rotate(120 12 12)"
      />
    </SvgIcon>
  );
}

function JavaCupIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      {/* Steam wisps */}
      <path
        d="M8.5 3.6c-.8 1.1.8 2 0 3.1M12.5 3.2c-.8 1.2.8 2.1 0 3.3"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      {/* Cup body */}
      <path
        d="M4.8 9.2h11.4v4.6a4.5 4.5 0 0 1-4.5 4.5H9.3a4.5 4.5 0 0 1-4.5-4.5V9.2Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      {/* Handle */}
      <path
        d="M16.2 10.4h1.7a2.2 2.2 0 1 1 0 4.4h-1.7"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Saucer */}
      <path
        d="M4.2 21.1h13"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </SvgIcon>
  );
}

function KotlinIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="M4.5 4.5h15L12 12l7.5 7.5h-15v-15Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </SvgIcon>
  );
}

function RustGearIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="12" cy="12" r="5.6" stroke="currentColor" strokeWidth="1.85" />
      <circle cx="12" cy="12" r="1.9" fill="currentColor" />
      <path
        d="M12 3.2v2.1M12 18.7v2.1M3.2 12h2.1M18.7 12h2.1M5.8 5.8l1.5 1.5M16.7 16.7l1.5 1.5M18.2 5.8l-1.5 1.5M7.3 16.7l-1.5 1.5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </SvgIcon>
  );
}

function PythonIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="M11.8 3.5c-3.1 0-3.3 1.4-3.3 2.8v2h5.2v.9H7.1c-1.8 0-3.3 1.1-3.3 3.2 0 2.1 1.4 3.2 3.1 3.2h1.6v-2c0-1.6 1.3-2.9 3-2.9h4c1.3 0 2.3-1 2.3-2.3V5.8c0-1.3-1.1-2.3-2.7-2.3h-3.3Z"
        fill="#3b82f6"
      />
      <path
        d="M12.2 20.5c3.1 0 3.3-1.4 3.3-2.8v-2h-5.2v-.9h6.6c1.8 0 3.3-1.1 3.3-3.2 0-2.1-1.4-3.2-3.1-3.2h-1.6v2c0 1.6-1.3 2.9-3 2.9h-4c-1.3 0-2.3 1-2.3 2.3v2.6c0 1.3 1.1 2.3 2.7 2.3h3.3Z"
        fill="#eab308"
      />
      <circle cx="10.2" cy="6.1" r="0.9" fill="#ffffff" />
      <circle cx="13.8" cy="17.9" r="0.9" fill="#ffffff" />
    </SvgIcon>
  );
}

function BracesIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="M9.2 4.5C7.6 4.5 7 5.4 7 6.8v2.6c0 1.2-.7 2-1.8 2.6 1.1.6 1.8 1.4 1.8 2.6v2.6c0 1.4.6 2.3 2.2 2.3"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14.8 4.5c1.6 0 2.2.9 2.2 2.3v2.6c0 1.2.7 2 1.8 2.6-1.1.6-1.8 1.4-1.8 2.6v2.6c0 1.4-.6 2.3-2.2 2.3"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SvgIcon>
  );
}

function CssHashIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="M9.5 4.5 7.5 19.5M16.5 4.5l-2 15M4.5 9.2h15M3.8 14.8h15"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </SvgIcon>
  );
}

function CodeTagsIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="M8.5 7.5 3.8 12l4.7 4.5M15.5 7.5l4.7 4.5-4.7 4.5M13.5 5.5l-3 13"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SvgIcon>
  );
}

function MarkdownIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <rect
        x="2.8"
        y="5.2"
        width="18.4"
        height="13.6"
        rx="2.4"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <path
        d="M6.2 15.2V8.8l2.7 3.2 2.7-3.2v6.4M16.2 8.8v5.8m0 0-2-2m2 2 2-2"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SvgIcon>
  );
}

function ShellIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="m5 7.5 5 4.5-5 4.5M12 16.5h7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SvgIcon>
  );
}

function ConfigIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <path
        d="M4.5 7h15M4.5 12h15M4.5 17h15"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="9" cy="7" r="2" fill="var(--row-bg, var(--canvas, #fff))" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="15.5" cy="12" r="2" fill="var(--row-bg, var(--canvas, #fff))" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="10.5" cy="17" r="2" fill="var(--row-bg, var(--canvas, #fff))" stroke="currentColor" strokeWidth="1.7" />
    </SvgIcon>
  );
}

function DatabaseIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <ellipse cx="12" cy="6.2" rx="7.2" ry="2.7" stroke="currentColor" strokeWidth="1.75" />
      <path
        d="M4.8 6.2v11.6c0 1.5 3.2 2.7 7.2 2.7s7.2-1.2 7.2-2.7V6.2"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <path
        d="M4.8 12c0 1.5 3.2 2.7 7.2 2.7s7.2-1.2 7.2-2.7"
        stroke="currentColor"
        strokeWidth="1.65"
      />
    </SvgIcon>
  );
}

function ImageFileIcon({ size }: { size: number }) {
  return (
    <SvgIcon size={size}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.4" stroke="currentColor" strokeWidth="1.75" />
      <circle cx="9" cy="9.5" r="1.5" fill="currentColor" />
      <path
        d="m5 17 4.4-4.2a1.2 1.2 0 0 1 1.7 0L14 15.6l1.7-1.7a1.2 1.2 0 0 1 1.7 0L19.5 16"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </SvgIcon>
  );
}

function MonogramBadge({
  label,
  size,
}: {
  label: string;
  size: number;
}) {
  const fontSize = label.length >= 3 ? 7.2 : 8.5;
  return (
    <SvgIcon size={size}>
      <rect
        x="2.4"
        y="3.2"
        width="19.2"
        height="17.6"
        rx="4"
        fill="currentColor"
        fillOpacity="0.13"
        stroke="currentColor"
        strokeWidth="1.55"
      />
      <text
        x="12"
        y={12 + fontSize * 0.36}
        textAnchor="middle"
        fill="currentColor"
        fontSize={fontSize}
        fontWeight="700"
        fontFamily="Inter, sans-serif"
        letterSpacing="-0.04em"
      >
        {label}
      </text>
    </SvgIcon>
  );
}

export function FileTypeBadge({ fileName, inline = false, className }: FileTypeBadgeProps) {
  const baseName = fileName.split("/").pop() ?? fileName;
  const lower = baseName.toLowerCase();
  const isTest = /\.(test|spec)\.[a-z0-9]+$/.test(lower);
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot + 1) : "";
  const iconSize = 14;
  const wrapClass = inline
    ? `chat-file-link-icon${className ? ` ${className}` : ""}`
    : `inline-flex h-4 w-4 shrink-0 items-center justify-center${className ? ` ${className}` : ""}`;

  if (ext === "java") {
    return (
      <span className={`${wrapClass} text-[#e06b60]`}>
        <JavaCupIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "class") {
    return (
      <span className={`${wrapClass} text-[#3b82f6]`}>
        <SvgIcon size={iconSize}>
          <circle
            cx="12"
            cy="12"
            r="8.8"
            fill="currentColor"
            fillOpacity="0.13"
            stroke="currentColor"
            strokeWidth="1.65"
          />
          <text
            x="12"
            y="15.4"
            textAnchor="middle"
            fill="currentColor"
            fontSize="10.5"
            fontWeight="700"
            fontFamily="Inter, sans-serif"
          >
            C
          </text>
        </SvgIcon>
      </span>
    );
  }

  if (ext === "kt" || ext === "kts") {
    return (
      <span className={`${wrapClass} text-[#8b5cf6]`}>
        <KotlinIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "tsx" || ext === "jsx") {
    return (
      <span className={`${wrapClass} text-[#0ea5e9]`}>
        <ReactAtomIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "ts" || ext === "mts" || ext === "cts") {
    return (
      <span className={`${wrapClass} ${isTest ? "text-[#ea580c]" : "text-[#2563eb]"}`}>
        <MonogramBadge label="TS" size={iconSize} />
      </span>
    );
  }

  if (ext === "js" || ext === "mjs" || ext === "cjs") {
    return (
      <span className={`${wrapClass} ${isTest ? "text-[#ea580c]" : "text-[#ca8a04]"}`}>
        <MonogramBadge label="JS" size={iconSize} />
      </span>
    );
  }

  if (ext === "rs") {
    return (
      <span className={`${wrapClass} text-[#ea580c]`}>
        <RustGearIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "py" || ext === "pyi") {
    return (
      <span className={wrapClass}>
        <PythonIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "go") {
    return (
      <span className={`${wrapClass} text-[#0891b2]`}>
        <MonogramBadge label="GO" size={iconSize} />
      </span>
    );
  }

  if (ext === "css" || ext === "scss" || ext === "sass" || ext === "less") {
    return (
      <span className={`${wrapClass} text-[#2563eb]`}>
        <CssHashIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "json" || ext === "jsonc" || ext === "json5") {
    return (
      <span className={`${wrapClass} text-[#d97706]`}>
        <BracesIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "md" || ext === "mdx" || ext === "markdown") {
    return (
      <span className={`${wrapClass} text-[#64748b]`}>
        <MarkdownIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "vue") {
    return (
      <span className={`${wrapClass} text-[#10b981]`}>
        <CodeTagsIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "html" || ext === "htm" || ext === "xml" || ext === "svg" || ext === "svelte" || ext === "astro") {
    return (
      <span className={`${wrapClass} text-[#ea580c]`}>
        <CodeTagsIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "fish") {
    return (
      <span className={`${wrapClass} text-ok`}>
        <ShellIcon size={iconSize} />
      </span>
    );
  }

  if (
    ext === "yml" ||
    ext === "yaml" ||
    ext === "toml" ||
    ext === "ini" ||
    ext === "properties" ||
    ext === "conf" ||
    ext === "cfg" ||
    ext === "env" ||
    lower === ".env" ||
    lower.startsWith(".env.")
  ) {
    return (
      <span className={`${wrapClass} text-[#7c3aed]`}>
        <ConfigIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "sql" || ext === "prisma" || ext === "graphql" || ext === "gql") {
    return (
      <span className={`${wrapClass} text-[#0284c7]`}>
        <DatabaseIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp" || ext === "ico" || ext === "bmp") {
    return (
      <span className={`${wrapClass} text-[#8b5cf6]`}>
        <ImageFileIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "c" || ext === "cc" || ext === "cpp" || ext === "cxx" || ext === "h" || ext === "hpp") {
    return (
      <span className={`${wrapClass} text-[#2563eb]`}>
        <MonogramBadge label={ext === "c" || ext === "h" ? "C" : "C++"} size={iconSize} />
      </span>
    );
  }

  if (ext === "swift") {
    return (
      <span className={`${wrapClass} text-[#f97316]`}>
        <MonogramBadge label="SW" size={iconSize} />
      </span>
    );
  }

  if (ext === "rb") {
    return (
      <span className={`${wrapClass} text-[#dc2626]`}>
        <MonogramBadge label="RB" size={iconSize} />
      </span>
    );
  }

  if (ext === "php") {
    return (
      <span className={`${wrapClass} text-[#6366f1]`}>
        <MonogramBadge label="PHP" size={iconSize} />
      </span>
    );
  }

  if (ext === "scala") {
    return (
      <span className={`${wrapClass} text-[#dc2626]`}>
        <MonogramBadge label="SC" size={iconSize} />
      </span>
    );
  }

  if (ext === "groovy" || ext === "gradle") {
    return (
      <span className={`${wrapClass} text-[#0d9488]`}>
        <ConfigIcon size={iconSize} />
      </span>
    );
  }

  if (ext === "proto") {
    return (
      <span className={`${wrapClass} text-[#0891b2]`}>
        <CodeTagsIcon size={iconSize} />
      </span>
    );
  }

  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) {
    return (
      <span className={`${wrapClass} text-[#0284c7]`}>
        <MonogramBadge label="DK" size={iconSize} />
      </span>
    );
  }

  if (lower === "makefile" || lower === "gnumakefile") {
    return (
      <span className={`${wrapClass} text-[#d97706]`}>
        <ShellIcon size={iconSize} />
      </span>
    );
  }

  return (
    <span className={`${wrapClass} text-muted`}>
      <IconFile size={13} />
    </span>
  );
}
