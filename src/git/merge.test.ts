import { describe, expect, it } from "vitest";
import type { MergeConflict, RepoSummary } from "../bridge/types";
import { blockPrompt, chatPrompt, choiceText, editsFor, mergeText, merging, parseAdvice, parseMerge } from "./merge";

function conflict(working: string): MergeConflict {
  return { version:"v", base:"base", ours:"ours", theirs:"theirs", hasOurs:true, hasTheirs:true, binary:false, working };
}

describe("merge editor", () => {
  it("keeps automatically merged context, adjacent conflicts, base and final newline", () => {
    const parts = parseMerge(conflict("one\n<<<<<<< HEAD\nA\n||||||| base\nB\n=======\nC\n>>>>>>> origin\n<<<<<<< HEAD\n=======\nD\n>>>>>>> origin\ntail"));
    expect(parts).toHaveLength(4);
    expect(parts[1].base).toBe("B\n");
    expect(parts[2].ours).toBe("");
    expect(choiceText(parts[1],"both")).toBe("A\nC\n");
    const edits = editsFor(parts);
    edits[1] = { choice:"manual", text:"typed" };
    edits[2] = { choice:"theirs", text:parts[2].theirs };
    expect(mergeText(parts,edits,"\n")).toBe("one\ntyped\nD\ntail");
  });

  it("preserves CRLF, custom markers and intentional empty sides", () => {
    const parts=parseMerge(conflict("<<<<<<<<<< a\r\nx\r\n==========\r\n>>>>>>>>>> b\r\nend\r\n"));
    expect(parts[0].ours).toBe("x\r\n");
    expect(parts[0].theirs).toBe("");
    const edits=editsFor(parts);
    expect(mergeText(parts,edits,"\r\n")).toBe("end\r\n");
    edits[0]={choice:"manual",text:"y"};
    expect(mergeText(parts,edits,"\r\n")).toBe("y\r\nend\r\n");
  });

  it("does not silently discard partially edited or malformed conflicts", () => {
    for (const working of ["external edit\n", "<<<<<<< HEAD\nchanged\n", ""]) {
      const parts=parseMerge(conflict(working));
      expect(parts).toHaveLength(1);
      expect(parts[0].initial).toBe(working);
      expect(editsFor(parts)[0].choice).toBeUndefined();
    }
  });

  it("distinguishes an in-progress merge from completed and restore-only states", () => {
    expect(merging({mergeHead:"abc",unstaged:[]} as unknown as RepoSummary)).toBe(true);
    expect(merging({unstaged:[{status:"conflicted"}]} as RepoSummary)).toBe(true);
    expect(merging({unstaged:[]} as unknown as RepoSummary)).toBe(false);
  });

  it("limits AI requests to selected paths or block and rejects malformed responses", () => {
    const repo={relPath:"app",branch:"feature"} as RepoSummary;
    expect(chatPrompt(repo,["foo.ts"])).toContain('"foo.ts"');
    expect(chatPrompt(repo,["foo.ts"])).toContain("不要改动其他文件、提交");
    const parts=parseMerge(conflict("<<<<<<< local\nleft\n=======\nright\n>>>>>>> incoming\n"));
    expect(blockPrompt("f.ts",parts,0)).toContain('"ours":"left\\n"');
    const advice={reason:"保留两项",text:"  first\n  second\n"};
    expect(parseAdvice("```json\n"+JSON.stringify(advice)+"\n```")).toEqual(advice);
    expect(()=>parseAdvice("not json")).toThrow();
    expect(()=>parseAdvice(JSON.stringify({...advice,text:"<<<<< HEAD"}))).toThrow();
  });
});
