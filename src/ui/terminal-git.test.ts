import { describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import type { TerminalSession } from "../bridge/types";
import { attachCompletionMenu, type CompletionMenu } from "./TerminalCompletionMenu";
import { completionInput, gitCompletions } from "./terminal-git";

const repo = {
  commands: ["push", "fetch", "archive", "my-alias", "bad;name"],
  remotes: ["origin", "upstream"],
  branches: ["feature/ui", "main", "hot_fix", "feature/中文", "feature/$(bad)", "fix;cmd", "fix>out"],
  remoteBranches: ["origin/topic", "upstream/stable"],
  tags: ["v1.0"],
  ancestors: ["ff1234a new", "ef1234a old", "aa1234a first"],
};

const values = (line: string) => gitCompletions(line, repo)?.items.map((choice) => choice.value);

describe("terminal Git suggestions", () => {
  it("offers subcommands before their arguments, even outside a repository", () => {
    expect(values("git ")).toContain("push");
    expect(values("git p")?.slice(0, 2)).toEqual(["push", "pull"]);
    expect(values("git   res")).toEqual(["reset", "restore"]);
    expect(values("git rese")).toEqual(["reset"]);
    expect(gitCompletions("git p", { ...repo, branches: [], remotes: [] })?.items[0].value).toBe("push");
  });

  it("distinguishes remote, local branch, tracking branch and flags", () => {
    expect(values("git f")).toContain("fetch");
    expect(values("git arc")).toEqual(["archive"]);
    expect(values("git my-")).toEqual(["my-alias"]);
    expect(values("git fetch ")).toEqual(["origin", "upstream"]);
    expect(values("git remote sh")).toEqual(["show"]);
    expect(values("git remote show u")).toEqual(["upstream"]);
    expect(values("git fetch --p")).toEqual(["--prune"]);
    expect(values("git push o")).toEqual(["origin"]);
    expect(values("git push -u origin f")).toEqual(["feature/ui", "feature/中文"]);
    expect(values("git pull origin ")).toEqual(["topic"]);
    expect(values("git fetch upstream s")).toEqual(["stable"]);
    expect(values("git reset --h")).toEqual(["--hard"]);
    expect(values("git checkout v")).toEqual(["v1.0"]);
    expect(values("git switch f")).toEqual(["feature/ui", "feature/中文"]);
  });

  it("offers only real ancestors for reset, matching HEAD case insensitively", () => {
    expect(values("git reset h")).toEqual(["HEAD", "HEAD~1", "HEAD~2", "hot_fix"]);
    expect(values("git reset --soft head~")).toEqual(["HEAD~1", "HEAD~2"]);
    expect(gitCompletions("git reset h", repo)?.items[1].detail).toBe(repo.ancestors[1]);
    expect(completionInput("h", "HEAD~1")).toBe("\x7fHEAD~1");
    expect(completionInput("p", "push")).toBe("ush");
    expect(completionInput("feature/中", "feature/中文")).toBe("文");
  });

  it("never fabricates origin, branches or HEAD in empty and local-only repositories", () => {
    const empty = { commands: [], branches: [], remoteBranches: [], remotes: [], tags: [], ancestors: [] };
    expect(gitCompletions("git fe", empty)?.items[0].value).toBe("fetch");
    expect(gitCompletions("git reset --s", empty)?.items[0].value).toBe("--soft");
    for (const line of ["git push ", "git pull ", "git fetch ", "git checkout ", "git reset h"]) {
      expect(gitCompletions(line, empty)).toBeNull();
    }
    const local = { ...empty, branches: ["dev"] };
    expect(gitCompletions("git push origin ", local)).toBeNull();
    expect(gitCompletions("git switch d", local)?.items[0].value).toBe("dev");
    const remote = { ...empty, remotes: ["upstream"] };
    expect(gitCompletions("git fetch ", remote)?.items.map((item) => item.value)).toEqual(["upstream"]);
    expect(gitCompletions("git pull upstream ", remote)).toBeNull();
  });

  it("preserves normal Enter and shell editing for complete or unsupported input", () => {
    for (const line of [
      "git", "git push", "git reset", "git reset HEAD", "git push origin", "git push origin main",
      "git status ", "echo git p", "git push origin f;ls", "git commit -m hello",
      "git checkout -- f", "git checkout -b topic", "git diff HEAD ma", "git log\ngit p",
    ]) expect(values(line), line).toBeUndefined();
  });
});

it("matches ZLE hard wraps, inserts only the suffix and cancels stale menus", async () => {
  const term = new Terminal({ cols: 12, rows: 6 });
  const write = (text: string) => new Promise<void>((done) => term.write(text, done));
  const host = Object.assign(new EventTarget(), {
    clientWidth: 320, clientHeight: 400,
    querySelector: () => ({ clientWidth: 312, clientHeight: 360 }),
  }) as unknown as HTMLElement;
  const gitContext = vi.fn(async () => repo);
  const session = { gitContext } as unknown as TerminalSession;
  const render = vi.fn<(menu: CompletionMenu | null) => void>();
  const data = vi.fn();
  term.onData(data);
  vi.stubGlobal("document", { activeElement: term.textarea });
  const detach = attachCompletionMenu(term, Promise.resolve(session), host, render);
  try {
    await write("% ");
    term.input("git push origin f");
    await write("git push o\r\nrigin f");
    await vi.waitFor(() => expect(render.mock.lastCall?.[0]?.items[0].value).toBe("feature/ui"));
    render.mock.lastCall![0]!.accept(0);
    expect(data).toHaveBeenLastCalledWith("eature/ui");
    expect(render).toHaveBeenLastCalledWith(null);
    await write("eature/ui");
    term.input("\r");
    await write("\r\n% ");
    term.input("git p");
    await write("git p");
    term.input("\x03");
    await write("^C\r\n% ");
    expect(render).toHaveBeenLastCalledWith(null);
  } finally {
    detach();
    term.dispose();
    vi.unstubAllGlobals();
  }
});
