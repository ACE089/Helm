import { describe, expect, it } from "vitest";
import type { SkillItem, WorkspaceGitSnapshot } from "../bridge/types";
import type { AttachmentItem } from "../chat/composer-model";
import { buildMentionDeckItems, extractGitChangedFiles } from "./mention-deck-model";

function makeRepo(overrides: Partial<WorkspaceGitSnapshot["repos"][number]> = {}) {
  return {
    relPath: ".",
    name: "app",
    absPath: "/path/to/workspace",
    branch: "main",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: true,
    staged: [],
    unstaged: [],
    totalChanged: 0,
    additions: 0,
    deletions: 0,
    error: null,
    ...overrides,
  };
}

describe("extractGitChangedFiles", () => {
  it("flattens single-repo staged and unstaged changes, skips deleted files, and deduplicates", () => {
    const snapshot: WorkspaceGitSnapshot = {
      cwd: "/path/to/workspace",
      totalChangedFiles: 2,
      totalAdditions: 17,
      totalDeletions: 11,
      scannedAtMs: 0,
      repos: [
        makeRepo({
          staged: [
            {
              path: "src/app.ts",
              oldPath: null,
              workspaceRelPath: "src/app.ts",
              status: "modified",
              staged: true,
              additions: 5,
              deletions: 1,
            },
            {
              path: "src/removed.ts",
              oldPath: null,
              workspaceRelPath: "src/removed.ts",
              status: "deleted",
              staged: true,
              additions: 0,
              deletions: 10,
            },
          ],
          unstaged: [
            {
              path: "src/app.ts",
              oldPath: null,
              workspaceRelPath: "src/app.ts",
              status: "conflicted",
              staged: false,
              additions: null,
              deletions: null,
            },
            {
              path: "src/new.ts",
              oldPath: null,
              workspaceRelPath: "src/new.ts",
              status: "untracked",
              staged: false,
              additions: 12,
              deletions: 0,
            },
          ],
        }),
      ],
    };

    const files = extractGitChangedFiles(snapshot);
    expect(files).toEqual([
      {
        workspaceRelPath: "src/app.ts",
        repoFilePath: "src/app.ts",
        repoName: null,
        status: "conflicted",
        staged: false,
      },
      {
        workspaceRelPath: "src/new.ts",
        repoFilePath: "src/new.ts",
        repoName: null,
        status: "untracked",
        staged: false,
      },
    ]);
  });

  it("supports multi-repo workspaces, attaches repo names, and skips errored repos", () => {
    const snapshot: WorkspaceGitSnapshot = {
      cwd: "/path/to/workspace",
      totalChangedFiles: 2,
      totalAdditions: 17,
      totalDeletions: 11,
      scannedAtMs: 0,
      repos: [
        makeRepo({
          relPath: "frontend",
          name: "frontend",
          absPath: "/path/to/workspace/frontend",
          unstaged: [
            {
              path: "src/index.tsx",
              oldPath: null,
              workspaceRelPath: "frontend/src/index.tsx",
              status: "modified",
              staged: false,
              additions: 3,
              deletions: 2,
            },
          ],
        }),
        makeRepo({
          relPath: "backend",
          name: "backend",
          absPath: "/path/to/workspace/backend",
          staged: [
            {
              path: "src/main.rs",
              oldPath: null,
              workspaceRelPath: "backend/src/main.rs",
              status: "added",
              staged: true,
              additions: 20,
              deletions: 0,
            },
          ],
        }),
        makeRepo({
          relPath: "broken",
          name: "broken",
          error: "not a git repository",
          unstaged: [
            {
              path: "ignored.txt",
              oldPath: null,
              workspaceRelPath: "broken/ignored.txt",
              status: "modified",
              staged: false,
              additions: 1,
              deletions: 0,
            },
          ],
        }),
      ],
    };

    const files = extractGitChangedFiles(snapshot);
    expect(files).toEqual([
      {
        workspaceRelPath: "frontend/src/index.tsx",
        repoFilePath: "src/index.tsx",
        repoName: "frontend",
        status: "modified",
        staged: false,
      },
      {
        workspaceRelPath: "backend/src/main.rs",
        repoFilePath: "src/main.rs",
        repoName: "backend",
        status: "added",
        staged: true,
      },
    ]);
  });
});

describe("buildMentionDeckItems", () => {
  const attachments: AttachmentItem[] = [
    {
      id: "v1",
      kind: "video",
      index: 1,
      name: "demo.mp4",
      path: "/path/to/workspace/media/demo.mp4",
      previewUrl: "helm-media://localhost/abc",
    },
  ];
  const gitChangedFiles = [
    {
      workspaceRelPath: "src/ui/Composer.tsx",
      repoFilePath: "src/ui/Composer.tsx",
      repoName: null,
      status: "modified" as const,
      staged: false,
    },
    {
      workspaceRelPath: "media/demo.mp4",
      repoFilePath: "media/demo.mp4",
      repoName: null,
      status: "untracked" as const,
      staged: false,
    },
  ];
  const projectFiles = [
    "src/ui/Composer.tsx",
    "src/ui/MentionDeck.tsx",
    "media/demo.mp4",
  ];
  const skills: SkillItem[] = [
    {
      name: "Code Review",
      slug: "code-review",
      description: "Review pull requests thoroughly",
      scope: "user",
      source: "user",
    },
  ];

  it("orders attachments, git changes, project files, skills, and local picker while deduplicating", () => {
    const items = buildMentionDeckItems({
      query: "",
      cwd: "/path/to/workspace",
      attachments,
      gitChangedFiles,
      projectFiles,
      skills,
      allowFiles: true,
      allowSkills: true,
      allowPickLocalFile: true,
    });

    expect(items.map((item) => `${item.kind}:${item.key}`)).toEqual([
      "attachment:att:v1",
      "gitChanged:git:src/ui/Composer.tsx",
      "projectFile:file:src/ui/MentionDeck.tsx",
      "skill:skill:user:code-review",
      "pickLocalFile:action:pick-local-file",
    ]);
  });

  it("filters across skills, git changes, and local file action by query", () => {
    const skillMatch = buildMentionDeckItems({
      query: "review",
      cwd: "/path/to/workspace",
      attachments,
      gitChangedFiles,
      projectFiles,
      skills,
      allowFiles: true,
      allowSkills: true,
      allowPickLocalFile: true,
    });
    expect(skillMatch.map((i) => i.kind)).toEqual(["skill"]);

    const localMatch = buildMentionDeckItems({
      query: "本地",
      cwd: "/path/to/workspace",
      attachments,
      gitChangedFiles,
      projectFiles,
      skills,
      allowFiles: true,
      allowSkills: true,
      allowPickLocalFile: true,
    });
    expect(localMatch.map((i) => i.kind)).toEqual(["pickLocalFile"]);
  });

  it("respects disabled capability flags", () => {
    const items = buildMentionDeckItems({
      query: "",
      cwd: "/path/to/workspace",
      attachments,
      gitChangedFiles,
      projectFiles,
      skills,
      allowFiles: false,
      allowSkills: false,
      allowPickLocalFile: false,
    });
    expect(items.map((i) => i.kind)).toEqual(["attachment"]);
  });
});
