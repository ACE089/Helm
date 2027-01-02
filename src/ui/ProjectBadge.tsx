import { useEffect, useState } from "react";
import { projectNameOf } from "../sidebar-order";
import { IconGitBranch } from "./Icons";
import { loadProjectAvatar, projectAvatarTone, projectInitial, type ProjectAvatar } from "./project-avatar";

const badgeAvatarCache = new Map<string, ProjectAvatar | null>();

export function useProjectAvatar(cwd: string, refreshTick = 0): ProjectAvatar | null {
  const [avatar, setAvatar] = useState<ProjectAvatar | null>(() => (cwd ? badgeAvatarCache.get(cwd) ?? null : null));

  useEffect(() => {
    if (!cwd) {
      setAvatar(null);
      return;
    }
    let active = true;
    void loadProjectAvatar(cwd)
      .then((value) => {
        badgeAvatarCache.set(cwd, value);
        if (active) setAvatar(value);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cwd, refreshTick]);

  return avatar;
}

export function ProjectAvatarMark({
  cwd,
  size = "xs",
  refreshTick = 0,
}: {
  cwd: string;
  size?: "xs" | "sm";
  refreshTick?: number;
}) {
  const avatar = useProjectAvatar(cwd, refreshTick);
  const tone = projectAvatarTone(cwd);
  const dimensions =
    size === "sm"
      ? "size-[18px] rounded-[5px] text-[10px]"
      : "size-[16px] rounded-[4.5px] text-[9.5px]";
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden font-semibold leading-none ${dimensions} ${tone}`}
    >
      {avatar && "image" in avatar ? (
        <img src={avatar.image} alt="" className="size-full object-cover" />
      ) : (
        avatar?.initial || projectInitial(projectNameOf(cwd))
      )}
    </span>
  );
}

export function ProjectBadge({
  cwd,
  name,
  spaceName,
  title,
  compact = false,
  refreshTick = 0,
  className = "",
}: {
  cwd: string;
  name?: string;
  spaceName?: string;
  title?: string;
  compact?: boolean;
  refreshTick?: number;
  className?: string;
}) {
  const displayName = name || projectNameOf(cwd);
  return (
    <span
      title={title ?? [displayName, spaceName].filter(Boolean).join(" / ")}
      className={`task-project-chip inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-[6px] text-ui-xs ${
        compact ? "py-[1px] pl-[2px] pr-1.5" : "py-[2px] pl-[3px] pr-2"
      } ${className}`}
    >
      <ProjectAvatarMark cwd={cwd} size="xs" refreshTick={refreshTick} />
      <span className="truncate font-medium text-ink/85">{displayName}</span>
      {spaceName && (
        <>
          <span aria-hidden="true" className="h-2.5 w-px shrink-0 bg-line-default" />
          <span className="inline-flex min-w-0 items-center gap-1 text-muted">
            <IconGitBranch size={11} className="shrink-0 text-subtle" />
            <span className="truncate">{spaceName}</span>
          </span>
        </>
      )}
    </span>
  );
}
