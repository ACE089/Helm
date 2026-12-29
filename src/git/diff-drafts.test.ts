import { afterEach, describe, expect, it } from "vitest";
import { beginDiffSave, type DiffBase, diffDraftKey, discardDiffDraft, editDiffDraft, tabDiffDrafts, useDiffDrafts } from "./diff-drafts";
import { matchesWorkingHunks } from "./hunk-revert";

const cwd = "/path/to/workspace";
const tab = "tab";
const original = { baseText: "original\n", stamp: "v1", eol: "\r\n" } as const;
const changed = { baseText: "external change\n", stamp: "v2", eol: "\n" } as const;

function source(tabId: string, path: string) {
  const [repo, name] = path.split("/");
  return {
    tabId, cwd, repoRelPath: name ? repo : ".",
    file: {
      path: name ?? path, workspaceRelPath: path, oldPath: null, status: "modified" as const,
      staged: false, additions: 1, deletions: 1,
    },
  };
}

afterEach(() => useDiffDrafts.setState({}, true));

describe.each(["file.ts", "repo-a/file.ts"])("working diff draft for %s", (path) => {
  const key = diffDraftKey(tab, cwd, path);
  const current = () => useDiffDrafts.getState()[key];
  const edit = (fullText: string, base: DiffBase = original) =>
    editDiffDraft(source(tab, path), base, { fullText, hunks: [] });

  it("retains the original revision and EOL through navigation and background reads", () => {
    edit("my edit");
    editDiffDraft(source(tab, "repo-b/file.ts"), changed, { fullText: "second file", hunks: [] });
    editDiffDraft(source("other-tab", path), changed, { fullText: "another view", hunks: [] });
    expect(current().fullText).toBe("my edit");
    edit("more typing", changed);
    expect(current()).toMatchObject({ ...original, fullText: "more typing" });
    expect(tabDiffDrafts(tab)).toHaveLength(2);
    const finish = beginDiffSave(key, current())!;
    finish({ conflict: true });
    expect(current()).toMatchObject({ ...original, fullText: "more typing", conflict: true });
    discardDiffDraft(key, current());
    expect(tabDiffDrafts(tab)).toHaveLength(1);
    expect(tabDiffDrafts("other-tab")).toHaveLength(1);
  });

  it("keeps newer input and advances its base only on a successful write", () => {
    edit("saving");
    const finish = beginDiffSave(key, current())!;
    expect(beginDiffSave(key, current())).toBeUndefined();
    edit(original.baseText);
    finish({ stamp: "saved" });
    expect(current()).toMatchObject({ stamp: "saved", baseText: "saving", fullText: original.baseText });
    beginDiffSave(key, current())!({ stamp: "saved-again" });
    expect(current()).toBeUndefined();
  });

  it("ignores a late save or discard for a replaced draft", () => {
    edit("first");
    const finish = beginDiffSave(key, current())!;
    const previous = current();
    discardDiffDraft(key, previous);
    edit("second", changed);
    finish({ stamp: "late" });
    discardDiffDraft(key, previous);
    expect(current()).toMatchObject({ ...changed, fullText: "second" });
    edit(changed.baseText, changed);
    expect(current()).toBeUndefined();
  });
});

it("does not enable edits against a stale hunk after the working file changes", () => {
  const hunks = [{
    oldStart: 1, newStart: 1, oldCount: 0, newCount: 1, header: "", sectionHeading: "",
    lines: [{ type: "add" as const, oldLine: null, newLine: 1, text: "original" }],
  }];
  expect(matchesWorkingHunks(original.baseText, hunks)).toBe(true);
  expect(matchesWorkingHunks(changed.baseText, hunks)).toBe(false);
});
