import { describe, expect, it } from "vitest";
import {
  applyWordHighlightsToHtml,
  computeHunkWordDiffs,
  computeSplitWordDiffs,
  computeWordDiff,
  MAX_WORD_DIFF_TOKENS,
} from "./word-diff";

describe("word-diff", () => {
  it("computes precise token-level ranges for identifier and literal changes", () => {
    const oldText = "const totalCount = items.length + 1;";
    const newText = "const activeCount = items.length + 2;";
    const { delRanges, addRanges } = computeWordDiff(oldText, newText);

    expect(delRanges.map((r) => oldText.slice(r.start, r.end))).toEqual(["totalCount", "1"]);
    expect(addRanges.map((r) => newText.slice(r.start, r.end))).toEqual(["activeCount", "2"]);
  });

  it("handles empty strings and identical strings gracefully", () => {
    expect(computeWordDiff("", "")).toEqual({ delRanges: [], addRanges: [] });
    expect(computeWordDiff("same line", "same line")).toEqual({ delRanges: [], addRanges: [] });

    const ins = computeWordDiff("", "added text");
    expect(ins.delRanges).toEqual([]);
    expect(ins.addRanges).toEqual([{ start: 0, end: "added text".length }]);

    const del = computeWordDiff("removed text", "");
    expect(del.delRanges).toEqual([{ start: 0, end: "removed text".length }]);
    expect(del.addRanges).toEqual([]);
  });

  it("handles Unicode and Chinese text accurately without splitting characters or surrogate pairs", () => {
    const oldText = "返回文件列表 🚀";
    const newText = "返回变更列表 🚀";
    const { delRanges, addRanges } = computeWordDiff(oldText, newText);

    expect(delRanges.map((r) => oldText.slice(r.start, r.end))).toEqual(["文件"]);
    expect(addRanges.map((r) => newText.slice(r.start, r.end))).toEqual(["变更"]);

    const emojiOld = "状态：🚀 完成";
    const emojiNew = "状态：✨ 完成";
    const emojiDiff = computeWordDiff(emojiOld, emojiNew);
    expect(emojiDiff.delRanges.map((r) => emojiOld.slice(r.start, r.end))).toEqual(["🚀"]);
    expect(emojiDiff.addRanges.map((r) => emojiNew.slice(r.start, r.end))).toEqual(["✨"]);
  });

  it("falls back to whole-line tint (empty ranges) when token count exceeds 300", () => {
    const manyOld = Array.from({ length: MAX_WORD_DIFF_TOKENS + 10 }, (_, i) => `k${i}`).join(" ");
    const manyNew = Array.from({ length: MAX_WORD_DIFF_TOKENS + 10 }, (_, i) => `v${i}`).join(" ");
    expect(computeWordDiff(manyOld, manyNew)).toEqual({ delRanges: [], addRanges: [] });

    const megaLine = "a".repeat(10_000);
    expect(computeWordDiff(megaLine, `${megaLine}_b`)).toEqual({ delRanges: [], addRanges: [] });
  });

  it("skips intraline word highlights when paired lines are largely rewritten or heavily fragmented", () => {
    // Completely different code sharing only indentation and semicolon
    expect(
      computeWordDiff(
        "    const legacyTimeout = config.oldTimeout ?? 3000;",
        "    throw new Error('Missing required endpoint configuration');",
      ),
    ).toEqual({ delRanges: [], addRanges: [] });

    // Heavily rewritten prose comment sharing only sporadic keywords, spaces, and a coincidental CJK char ("会")
    expect(
      computeWordDiff(
        "    // 保留接口请求原始执行 Schema，供校验规则在 parse() 后仍可区分默认会话 Schema 与显式对象 Schema",
        "    // 记录请求传入的原始 Schema：下面 parse() 会把 query 里表的 Schema（如 A.B 的 A）写回 targetName，",
      ),
    ).toEqual({ delRanges: [], addRanges: [] });

    // Heavily rewritten code sharing only keywords/punctuation (`const`, `=`, `(`, `,`, `);`)
    expect(
      computeWordDiff(
        "    const result = fetchUserById(userId, options);",
        "    const status = validateToken(session, fallback);",
      ),
    ).toEqual({ delRanges: [], addRanges: [] });

    // Targeted tweak inside a long comment stays razor sharp
    const commentOld = "    // 保留接口请求原始执行 Schema，供引擎 A 规则使用";
    const commentNew = "    // 保留接口请求原始执行 Schema，供引擎 B 规则使用";
    const commentDiff = computeWordDiff(commentOld, commentNew);
    expect(commentDiff.delRanges.map((r) => commentOld.slice(r.start, r.end))).toEqual(["A"]);
    expect(commentDiff.addRanges.map((r) => commentNew.slice(r.start, r.end))).toEqual(["B"]);

    // Single-spot expansion from a short literal to a longer expression stays crisp
    const expandOld = "const timeout = 3000;";
    const expandNew = "const timeout = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;";
    const expandDiff = computeWordDiff(expandOld, expandNew);
    expect(expandDiff.delRanges.map((r) => expandOld.slice(r.start, r.end))).toEqual(["3000"]);
    expect(expandDiff.addRanges.map((r) => expandNew.slice(r.start, r.end))).toEqual([
      "config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS",
    ]);

    // Partial edit adding a property keeps crisp word emphasis
    const partialOld = "  body: JSON.stringify({ orderId, amount }),";
    const partialNew = "  body: JSON.stringify({ orderId, amount, idempotencyKey: idemKey }),";
    const partial = computeWordDiff(partialOld, partialNew);
    expect(partial.delRanges).toEqual([]);
    expect(partial.addRanges.map((r) => partialNew.slice(r.start, r.end)).join("")).toContain(
      "idempotencyKey: idemKey",
    );
  });

  it("bridges pure whitespace and coincidental single-char CJK islands between adjacent edits", () => {
    // Space between two replaced words is bridged into one clean span instead of two noisy pills
    const oldText = "return computeResult(alpha beta, keepTail, extraFlag);";
    const newText = "return computeResult(gamma delta, keepTail, extraFlag);";
    const diff = computeWordDiff(oldText, newText);
    expect(diff.delRanges.map((r) => oldText.slice(r.start, r.end))).toEqual(["alpha beta"]);
    expect(diff.addRanges.map((r) => newText.slice(r.start, r.end))).toEqual(["gamma delta"]);

    // Coincidental single CJK character ("会" in "会话" vs "会把") is merged into one contiguous edit
    const zhOld = "检查默认会话配置并更新当前缓存状态值";
    const zhNew = "检查系统会把参数并更新当前缓存状态值";
    const zhDiff = computeWordDiff(zhOld, zhNew);
    expect(zhDiff.delRanges.map((r) => zhOld.slice(r.start, r.end))).toEqual(["默认会话配置"]);
    expect(zhDiff.addRanges.map((r) => zhNew.slice(r.start, r.end))).toEqual(["系统会把参数"]);
  });

  it("matches similar lines in order inside uneven hunks and never highlights blank-line pairs", () => {
    // Comment inserted above an edited code line: pair the edited code lines instead of del[0] with add[0]
    const uneven = computeHunkWordDiffs([
      { type: "del", text: "const result = computeScore(oldInput);" },
      { type: "add", text: "// Explain why we normalize the score first" },
      { type: "add", text: "const result = computeScore(newInput);" },
    ]);
    expect(uneven[0]).toEqual([{ start: 28, end: 36 }]);
    expect(uneven[1]).toBeNull();
    expect(uneven[2]).toEqual([{ start: 28, end: 36 }]);

    // Deleting a blank line and adding a code line must not paint the entire code line dark green
    const blankPair = computeHunkWordDiffs([
      { type: "del", text: "   " },
      { type: "add", text: "const addedLine = true;" },
    ]);
    expect(blankPair).toEqual([null, null]);

    const splitBlank = computeSplitWordDiffs([
      { left: { kind: "del", text: "" }, right: { kind: "add", text: "const addedLine = true;" } },
    ]);
    expect(splitBlank.left[0]).toBeNull();
    expect(splitBlank.right[0]).toBeNull();
  });

  it("pairs contiguous del/add blocks in unified hunks and split rows", () => {
    const hunkRanges = computeHunkWordDiffs([
      { type: "context", text: "const x = 1;" },
      { type: "del", text: "const a = 10;" },
      { type: "del", text: "const b = 20;" },
      { type: "add", text: "const a = 11;" },
      { type: "add", text: "const b = 22;" },
      { type: "add", text: "const c = 30;" },
    ]);

    expect(hunkRanges[0]).toBeNull();
    expect(hunkRanges[1]).toEqual([{ start: 10, end: 12 }]);
    expect(hunkRanges[2]).toEqual([{ start: 10, end: 12 }]);
    expect(hunkRanges[3]).toEqual([{ start: 10, end: 12 }]);
    expect(hunkRanges[4]).toEqual([{ start: 10, end: 12 }]);
    expect(hunkRanges[5]).toBeNull();

    const splitRanges = computeSplitWordDiffs([
      {
        left: { kind: "del", text: "return foo(1);" },
        right: { kind: "add", text: "return bar(1);" },
      },
      {
        left: { kind: "empty", text: "" },
        right: { kind: "add", text: "return baz(2);" },
      },
    ]);

    expect(splitRanges.left[0]).toEqual([{ start: 7, end: 10 }]);
    expect(splitRanges.right[0]).toEqual([{ start: 7, end: 10 }]);
    expect(splitRanges.left[1]).toBeNull();
    expect(splitRanges.right[1]).toBeNull();
  });

  describe("applyWordHighlightsToHtml", () => {
    it("escapes plain text and wraps ranges when highlightedHtml is null", () => {
      const plain = `if (a < b && c === "x")`;
      const ranges = [{ start: 6, end: 12 }]; // "< b &&"
      const out = applyWordHighlightsToHtml(null, plain, ranges, "diff-word-add");
      expect(out).toBe(
        `if (a <span class="diff-word-add">&lt; b &amp;&amp;</span> c === &quot;x&quot;)`,
      );
    });

    it("never corrupts HTML entities like &lt;, &amp;, &quot;, &#x27;", () => {
      const plain = `const s = "<a & 'b'>";`;
      const html = `<span class="hljs-keyword">const</span> s = <span class="hljs-string">&quot;&lt;a &amp; &#x27;b&#x27;&gt;&quot;</span>;`;
      const start = plain.indexOf("<a");
      const end = plain.indexOf("'>") + 2;
      const out = applyWordHighlightsToHtml(html, plain, [{ start, end }], "diff-word-del");

      expect(out).toBe(
        `<span class="hljs-keyword">const</span> s = <span class="hljs-string">&quot;<span class="diff-word-del">&lt;a &amp; &#x27;b&#x27;&gt;</span>&quot;</span>;`,
      );
      expect(out).not.toContain("&<");
      expect(out).not.toContain("<span class=\"diff-word-del\">&lt</span>");
    });

    it("cleanly closes and reopens spans across nested highlight.js span boundaries", () => {
      const plain = "const fooBar = 42;";
      const html = `<span class="hljs-keyword">const</span> <span class="hljs-title"><span class="hljs-variable">fooBar</span></span> = <span class="hljs-number">42</span>;`;
      // Range spans from inside "const" ("st") across " fooBar" ("foo")
      const out = applyWordHighlightsToHtml(
        html,
        plain,
        [{ start: 3, end: 9 }],
        "diff-word-add",
      );

      expect(out).toBe(
        `<span class="hljs-keyword">con<span class="diff-word-add">st</span></span><span class="diff-word-add"> </span><span class="hljs-title"><span class="hljs-variable"><span class="diff-word-add">foo</span>Bar</span></span> = <span class="hljs-number">42</span>;`,
      );
      // Verify balanced <span> and </span> counts
      const opens = (out.match(/<span\b/g) ?? []).length;
      const closes = (out.match(/<\/span>/g) ?? []).length;
      expect(opens).toBe(closes);
    });

    it("handles Unicode / Chinese text inside highlight.js spans and preserves entities", () => {
      const plain = `const label = "返回文件列表 🚀";`;
      const html = `<span class="hljs-keyword">const</span> label = <span class="hljs-string">&quot;返回文件列表 🚀&quot;</span>;`;
      const { addRanges } = computeWordDiff(`const label = "返回旧列表 🚀";`, plain);
      // Wait: "文件" vs "旧"
      const idx = plain.indexOf("文件");
      const out = applyWordHighlightsToHtml(
        html,
        plain,
        [{ start: idx, end: idx + 2 }],
        "diff-word-add",
      );

      expect(addRanges.length).toBeGreaterThan(0);
      expect(out).toBe(
        `<span class="hljs-keyword">const</span> label = <span class="hljs-string">&quot;返回<span class="diff-word-add">文件</span>列表 🚀&quot;</span>;`,
      );
    });

    it("returns original html or empty string when ranges are empty or plainText is empty", () => {
      expect(applyWordHighlightsToHtml("<span>hi</span>", "hi", [], "diff-word-add")).toBe(
        "<span>hi</span>",
      );
      expect(applyWordHighlightsToHtml("", "", [{ start: 0, end: 1 }], "diff-word-add")).toBe("");
      expect(applyWordHighlightsToHtml(null, "", [], "diff-word-add")).toBe("");
    });
  });
});
