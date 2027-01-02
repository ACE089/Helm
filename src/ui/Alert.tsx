import type { ReactNode } from "react";
import { msg } from "../locale";
import { IconAlertCircle, IconAlertTriangle, IconCheckCircle, IconInfo, IconX } from "./Icons";

export type AlertVariant = "card" | "banner" | "inline" | "strip" | "accent";
export type AlertTone = "warn" | "danger" | "info" | "ok" | "neutral";

function DefaultAlertIcon({ tone, size }: { tone: AlertTone; size: number }) {
  switch (tone) {
    case "warn":
      return <IconAlertTriangle size={size} />;
    case "danger":
      return <IconAlertCircle size={size} />;
    case "ok":
      return <IconCheckCircle size={size} />;
    case "info":
    case "neutral":
    default:
      return <IconInfo size={size} />;
  }
}

export function Alert({
  variant = "inline",
  tone = "warn",
  title,
  meta,
  children,
  actions,
  onDismiss,
  dismissLabel,
  icon,
  indicator = "icon",
  compact = false,
  edge = "bottom",
  role,
  className = "",
}: {
  variant?: AlertVariant;
  tone?: AlertTone;
  title?: ReactNode;
  meta?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  icon?: ReactNode | null;
  indicator?: "icon" | "dot" | "none";
  compact?: boolean;
  edge?: "top" | "bottom" | "none";
  role?: "alert" | "status";
  className?: string;
}) {
  const iconSize =
    variant === "card"
      ? compact
        ? 14
        : 15
      : variant === "strip"
        ? 13.5
        : 14;

  const resolvedIcon =
    icon === null || indicator === "none"
      ? null
      : indicator === "dot"
        ? <span className="helm-alert-dot" aria-hidden="true" />
        : icon ?? <DefaultAlertIcon tone={tone} size={iconSize} />;

  return (
    <div
      role={role}
      data-tone={tone}
      data-edge={variant === "strip" ? edge : undefined}
      className={`helm-alert helm-alert--${variant}${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`}
    >
      {resolvedIcon && (
        variant === "card" && indicator !== "dot" ? (
          <span className="helm-alert-badge" aria-hidden="true">
            <span className="helm-alert-ring helm-alert-ring--outer" />
            <span className="helm-alert-ring helm-alert-ring--inner" />
            {(tone === "warn" || tone === "danger") && (
              <span className="helm-alert-ring helm-alert-ring--pulse" />
            )}
            <span className="helm-alert-badge-glyph">{resolvedIcon}</span>
          </span>
        ) : indicator === "dot" ? (
          resolvedIcon
        ) : (
          <span className="helm-alert-icon" aria-hidden="true">
            {resolvedIcon}
          </span>
        )
      )}

      <div className="helm-alert-main">
        <div className="helm-alert-body">
          {title && <div className="helm-alert-title">{title}</div>}
          {children && <div className="helm-alert-text">{children}</div>}
          {meta && <div className="helm-alert-meta">{meta}</div>}
        </div>
        {actions && <div className="helm-alert-actions">{actions}</div>}
      </div>

      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel ?? msg("关闭")}
          className="helm-alert-dismiss"
        >
          <IconX size={12} />
        </button>
      )}
    </div>
  );
}
