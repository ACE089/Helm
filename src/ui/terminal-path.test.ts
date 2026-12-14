import { describe, expect, it } from "vitest";
import { pathCompletions, pathQuery } from "./terminal-path";

describe("terminal path completion", () => {
  it("uses the literal parent and shows just the matching child name", () => {
    const query = pathQuery("cd ../n")!;
    expect(query).toMatchObject({ directory: "../", prefix: "n", directoriesOnly: true });
    expect(pathCompletions(query, [{ name: "notes-service", isDir: true }])?.items[0])
      .toMatchObject({ value: "notes-service/", insert: "notes-service", descend: "notes-service/" });
    expect(pathQuery("pushd ../../src/")).toMatchObject({ directory: "../../src/", prefix: "" });
    expect(pathQuery("cd ~/Doc")).toMatchObject({ directory: "~/", prefix: "Doc" });
    expect(pathQuery("cd /Users/demo/.co")).toMatchObject({ directory: "/Users/demo/", prefix: ".co" });
    expect(pathQuery("cd ./")).toMatchObject({ directory: "./", prefix: "" });
    expect(pathQuery("cd ")).toMatchObject({ directory: "", prefix: "" });
  });

  it("completes file arguments without overriding Git revisions, options or other shell input", () => {
    for (const line of ["ls -la s", "cat f", "open ./a", "vim s", "cp a b", "git add s",
      "git restore src/a", "git diff HEAD -- src/a", "git checkout -- s"]) {
      expect(pathQuery(line), line).toMatchObject({ directoriesOnly: false });
    }
    for (const line of ["cd ..", "cd -", "cd ~", "cd ~/abc && cat x", "cd $(cmd)/n",
      "cd x;echo", "cd ~/a/*", "cd foo bar", "ls -l", "git add .", "git add --p",
      "head -n ", "open -a ", "git restore --source ", "git checkout dev", "git push origin f", "git commit -m hi", "echo cd ../n"]) {
      expect(pathQuery(line), line).toBeNull();
    }
  });

  it("round trips escaped paths and closes quotes only on final insertion", () => {
    const entry = { name: "new dir (中文)", isDir: true };
    const choice = pathCompletions(pathQuery("cd ../ne")!, [entry])!.items[0];
    expect(choice.insert).toBe("new\\ dir\\ \\(中文\\)");
    expect(pathQuery("cd ../" + choice.descend + "x")).toMatchObject({
      directory: "../new dir (中文)/", prefix: "x", rawPrefix: "x",
    });
    const quoted = pathCompletions(pathQuery('cd "../ne')!, [entry])!.items[0];
    expect(quoted.insert).toBe('new dir (中文)"');
    expect(pathQuery('cd "../' + quoted.descend)).toMatchObject({ directory: "../new dir (中文)/", quote: '"' });
    expect(pathQuery("cat a\\ b")).toMatchObject({ prefix: "a b", rawPrefix: "a\\ b" });
  });

  it("escapes shell syntax and leaves complete paths alone", () => {
    const choice = (line: string, name: string) =>
      pathCompletions(pathQuery(line)!, [{ name, isDir: false }])?.items[0]?.insert;
    expect(choice("cat ", "doc;$(echo hi)")).toBe("doc\\;\\$\\(echo\\ hi\\)");
    expect(choice("cat ", "-n")).toBe("./-n");
    expect(choice("cat '", "it's")).toBe("it'\\''s'");
    expect(choice('cat "', 'a"$x')).toBe('a\\"\\$x"');
    expect(choice("cat ", "a\nb")).toBeUndefined();
    expect(choice("cat src/a", "a")).toBeUndefined();
    expect(pathCompletions(pathQuery("cd ../n")!, [])).toBeNull();
  });
});
