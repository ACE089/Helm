import type { GitFileStatus, SkillItem, WorkspaceGitSnapshot } from "../bridge/types";
import { matchesAttachmentQuery, type AttachmentItem } from "../chat/composer-model";

export interface GitChangedContextFile {
  /** Path relative to the workspace root (always POSIX `/` separators). */
  workspaceRelPath: string;
  /** Path relative to the owning repository. */
  repoFilePath: string;
  /** Owning repo name when the workspace contains multiple repos; null for single-repo workspaces. */
  repoName: string | null;
  status: GitFileStatus;
  staged: boolean;
}

export type MentionDeckItem =
  | { kind: "attachment"; key: string; attachment: AttachmentItem }
  | { kind: "gitChanged"; key: string; file: GitChangedContextFile }
  | { kind: "projectFile"; key: string; relPath: string }
  | { kind: "skill"; key: string; skill: SkillItem }
  | { kind: "pickLocalFile"; key: string };

const STATUS_PRIORITY: Record<GitFileStatus, number> = {
  conflicted: 0,
  modified: 1,
  added: 2,
  renamed: 3,
  copied: 4,
  untracked: 5,
  deleted: 6,
};

/**
 * Flatten uncommitted changed files from a workspace Git snapshot across both
 * single-repo and multi-repo workspaces, skipping deleted files (cannot be attached)
 * and deduplicating files that appear in both staged and unstaged lists.
 */
export function extractGitChangedFiles(
  snapshot: WorkspaceGitSnapshot | null | undefined,
): GitChangedContextFile[] {
  if (!snapshot || snapshot.repos.length === 0) return [];
  const multiRepo = snapshot.repos.length > 1;
  const byRelPath = new Map<string, GitChangedContextFile>();

  for (const repo of snapshot.repos) {
    if (repo.error) continue;
    const repoName = multiRepo ? repo.name : null;
    const combined = [...repo.unstaged, ...repo.staged];
    for (const change of combined) {
      if (change.status === "deleted") continue;
      const rel = (change.workspaceRelPath || change.path).replace(/\\/g, "/");
      if (!rel) continue;
      const existing = byRelPath.get(rel);
      if (!existing) {
        byRelPath.set(rel, {
          workspaceRelPath: rel,
          repoFilePath: change.path,
          repoName,
          status: change.status,
          staged: change.staged,
        });
      } else if (STATUS_PRIORITY[change.status] < STATUS_PRIORITY[existing.status]) {
        byRelPath.set(rel, {
          ...existing,
          status: change.status,
          staged: existing.staged || change.staged,
        });
      }
    }
  }

  return Array.from(byRelPath.values());
}

export function normalizeCwdPrefix(cwd: string): string {
  return cwd.endsWith("/") && cwd.length > 1 ? cwd.slice(0, -1) : cwd;
}

export function joinWorkspacePath(cwd: string, relPath: string): string {
  const cleanCwd = normalizeCwdPrefix(cwd);
  return cleanCwd ? `${cleanCwd}/${relPath}` : relPath;
}

function matchesText(haystacks: (string | null | undefined)[], query: string): boolean {
  if (!query) return true;
  for (const value of haystacks) {
    if (value && value.toLowerCase().includes(query)) return true;
  }
  return false;
}

export interface BuildMentionDeckParams {
  query: string;
  cwd: string;
  attachments: AttachmentItem[];
  gitChangedFiles: GitChangedContextFile[];
  projectFiles: string[];
  skills: SkillItem[];
  allowFiles: boolean;
  allowSkills: boolean;
  allowPickLocalFile: boolean;
  maxGitFiles?: number;
  maxProjectFiles?: number;
  maxSkills?: number;
}

/**
 * Build the ordered list of Mention Deck context suggestions:
 * 1. Current attachments
 * 2. Uncommitted Git changed files (single-repo & multi-repo)
 * 3. Workspace project files (deduped against attachments & Git changed files)
 * 4. Skills
 * 5. Local file picker quick action
 */
export function buildMentionDeckItems(params: BuildMentionDeckParams): MentionDeckItem[] {
  const {
    query,
    cwd,
    attachments,
    gitChangedFiles,
    projectFiles,
    skills,
    allowFiles,
    allowSkills,
    allowPickLocalFile,
    maxGitFiles = 8,
    maxProjectFiles = 12,
    maxSkills = 6,
  } = params;

  const q = query.trim().toLowerCase();
  const items: MentionDeckItem[] = [];

  for (const attachment of attachments) {
    if (matchesAttachmentQuery(attachment, query)) {
      items.push({
        kind: "attachment",
        key: `att:${attachment.id}`,
        attachment,
      });
    }
  }

  const attachedPaths = new Set(
    attachments.map((att) => att.path).filter((p): p is string => Boolean(p)),
  );
  const seenWorkspacePaths = new Set<string>();

  if (allowFiles) {
    let gitCount = 0;
    for (const file of gitChangedFiles) {
      if (gitCount >= maxGitFiles) break;
      const fullPath = joinWorkspacePath(cwd, file.workspaceRelPath);
      if (attachedPaths.has(fullPath)) continue;
      if (
        !matchesText(
          [file.workspaceRelPath, file.repoFilePath, file.repoName, file.status, "git"],
          q,
        )
      ) {
        continue;
      }
      seenWorkspacePaths.add(file.workspaceRelPath);
      items.push({
        kind: "gitChanged",
        key: `git:${file.workspaceRelPath}`,
        file,
      });
      gitCount += 1;
    }

    let fileCount = 0;
    for (const relPath of projectFiles) {
      if (fileCount >= maxProjectFiles) break;
      const normalized = relPath.replace(/\\/g, "/");
      if (seenWorkspacePaths.has(normalized)) continue;
      const fullPath = joinWorkspacePath(cwd, normalized);
      if (attachedPaths.has(fullPath)) continue;
      if (!matchesText([normalized], q)) continue;
      items.push({
        kind: "projectFile",
        key: `file:${normalized}`,
        relPath: normalized,
      });
      fileCount += 1;
    }
  }

  if (allowSkills && skills.length > 0) {
    let skillCount = 0;
    const seenSlugs = new Set<string>();
    for (const skill of skills) {
      if (skillCount >= maxSkills) break;
      if (seenSlugs.has(skill.slug)) continue;
      if (
        !matchesText(
          [skill.slug, `/${skill.slug}`, skill.name, skill.description, "skill", "技能"],
          q,
        )
      ) {
        continue;
      }
      seenSlugs.add(skill.slug);
      items.push({
        kind: "skill",
        key: `skill:${skill.scope}:${skill.slug}`,
        skill,
      });
      skillCount += 1;
    }
  }

  if (
    allowPickLocalFile &&
    (!q || matchesText(["本地文件", "选择本地文件", "上传", "local", "upload", "file"], q))
  ) {
    items.push({
      kind: "pickLocalFile",
      key: "action:pick-local-file",
    });
  }

  return items;
}
