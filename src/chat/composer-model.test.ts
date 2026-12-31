import { describe, expect, it } from "vitest";
import {
  appendCodeRefSegment,
  appendQueuedPrompt,
  appendQuoteSegment,
  attachmentDisplayLabel,
  countTextLines,
  editQueuedPrompt,
  expandPasteSegment,
  formatCodeRefLabel,
  formatCodeRefRange,
  formatCodeRefText,
  formatQueuedAttachmentSummary,
  formatQuoteMarkdown,
  hasBtwPrefixInSegments,
  hasDraftSegmentsContent,
  inlineQuotePreview,
  isImageAnchorBlockAt,
  matchComposerTrigger,
  matchesAttachmentQuery,
  normalizeAfterEditorInput,
  normalizeAttachments,
  normalizeQuotedText,
  parseCodeReferenceToken,
  parseImageAnchor,
  parseMarkdownQuotesToSegments,
  parseTextWithCodeRefsToSegments,
  pasteChipLabel,
  prepareDraftForQueue,
  reconcileEditingQueueIndex,
  reindexAttachments,
  removeAttachmentWithReindex,
  removeCodeRefSegment,
  removeMentionSegments,
  removePasteSegment,
  removeQueuedPromptAt,
  removeQuoteSegment,
  resolveComposerPermissionMode,
  resolveComposerSubmitMode,
  segmentsStructurallyEqual,
  segmentsToPlainText,
  serializeDraftForSend,
  serializeQueuedPrompt,
  shouldCollapsePastedText,
  splitQuotePreview,
  stripBtwPrefixFromSegments,
  takeQueuedPromptAt,
  textToSegments,
  type AttachmentItem,
  type DraftSegment,
} from "./composer-model";

describe("composer-model", () => {
  it("formats attachment display labels for image, video, and other kinds", () => {
    expect(attachmentDisplayLabel({ id: "1", kind: "image", index: 1, name: "screenshot.png" })).toBe("图片 1");
    expect(attachmentDisplayLabel({ id: "2", kind: "video", index: 2, name: "demo.mp4" })).toBe("视频 2");
    expect(attachmentDisplayLabel({ id: "3", kind: "code", index: 1, name: "reducer.ts" })).toBe("reducer.ts");
    expect(attachmentDisplayLabel({ id: "4", kind: "doc", index: 1, name: "README.md" })).toBe("README.md");
    expect(attachmentDisplayLabel({ id: "5", kind: "file", index: 1, name: "archive.bin" })).toBe("archive.bin");
  });

  it("round-trips plain text to segments and back", () => {
    expect(textToSegments("")).toEqual([]);
    const segments = textToSegments("hello world");
    expect(segments).toEqual([{ type: "text", text: "hello world" }]);
    expect(segmentsToPlainText(segments)).toBe("hello world");
  });

  it("prepends unmentioned non-image attachments at the head without duplicating mentioned ones", () => {
    const attachments: AttachmentItem[] = [
      { id: "a1", kind: "code", index: 1, name: "reducer.ts", path: "/Users/demo/app/src/reducer.ts" },
      { id: "a2", kind: "doc", index: 1, name: "notes.md", path: "/Users/other/notes.md" },
    ];
    const segments: DraftSegment[] = [
      { type: "text", text: "Compare with " },
      { type: "mention", attachmentId: "a2", label: "notes.md", path: "/Users/other/notes.md", kind: "doc" },
      { type: "text", text: " please" },
    ];
    const result = serializeDraftForSend(segments, attachments, "/Users/demo/app");
    expect(result.text).toBe("@src/reducer.ts\n\nCompare with @/Users/other/notes.md please");
    expect(result.images).toEqual([]);
    expect(result.displayText).toBe("Compare with @notes.md please");
  });

  it("places inline mentions at their exact positions without head duplication", () => {
    const attachments: AttachmentItem[] = [
      { id: "a1", kind: "code", index: 1, name: "app-store.ts", path: "/Users/demo/app/src/app-store.ts" },
    ];
    const segments: DraftSegment[] = [
      { type: "text", text: "Look at " },
      { type: "mention", attachmentId: "a1", label: "app-store.ts", kind: "code" },
      { type: "text", text: " carefully." },
    ];
    const result = serializeDraftForSend(segments, attachments, "/Users/demo/app");
    expect(result.text).toBe("Look at @src/app-store.ts carefully.");
    expect(result.displayText).toBe("Look at @app-store.ts carefully.");
  });

  it("expands repeated mentions of the same attachment (e.g. 视频 1 x 3)", () => {
    const attachments: AttachmentItem[] = [
      { id: "v1", kind: "video", index: 1, name: "clip.mp4", path: "/Users/demo/app/media/clip.mp4" },
    ];
    const segments: DraftSegment[] = [
      { type: "text", text: "First " },
      { type: "mention", attachmentId: "v1", label: "视频 1", kind: "video" },
      { type: "text", text: ", then " },
      { type: "mention", attachmentId: "v1", label: "视频 1", kind: "video" },
      { type: "text", text: ", finally " },
      { type: "mention", attachmentId: "v1", label: "视频 1", kind: "video" },
    ];
    const result = serializeDraftForSend(segments, attachments, "/Users/demo/app");
    expect(result.text).toBe("First @media/clip.mp4, then @media/clip.mp4, finally @media/clip.mp4");
    expect(result.displayText).toBe("First @视频 1, then @视频 1, finally @视频 1");
  });

  it("handles mixed image and file attachments with deduplicated images", () => {
    const attachments: AttachmentItem[] = [
      { id: "img1", kind: "image", index: 1, name: "pasted.png", mediaType: "image/png", data: "AAA" },
      { id: "img2", kind: "image", index: 2, name: "drop.jpg", path: "/Users/demo/app/assets/drop.jpg", mediaType: "image/jpeg", data: "BBB" },
      { id: "doc1", kind: "doc", index: 1, name: "spec.md", path: "/Users/demo/app/docs/my spec.md" },
    ];
    const segments: DraftSegment[] = [
      { type: "text", text: "Check " },
      { type: "mention", attachmentId: "img1", label: "图片 1", kind: "image" },
      { type: "text", text: " and " },
      { type: "mention", attachmentId: "img1", label: "图片 1", kind: "image" },
    ];
    const result = serializeDraftForSend(segments, attachments, "/Users/demo/app");
    expect(result.text).toBe('@"docs/my spec.md"\n\nCheck [图片 1] and [图片 1]');
    expect(result.images).toEqual([
      { mediaType: "image/png", data: "AAA", label: "[图片 1]" },
      { mediaType: "image/jpeg", data: "BBB", label: "[图片 2: assets/drop.jpg]" },
    ]);
    expect(result.displayText).toBe("Check @图片 1 and @图片 1");
  });

  it("re-indexes images and updates mention labels when removing an earlier image", () => {
    const initial = normalizeAttachments(
      [],
      [1, 2, 3, 4, 5].map((n) => ({
        id: `img-${n}`,
        kind: "image" as const,
        index: 1,
        name: `shot-${n}.png`,
        mediaType: "image/png",
        data: `DATA-${n}`,
      })),
    );
    const segments: DraftSegment[] = [
      { type: "text", text: "对比 " },
      { type: "mention", attachmentId: "img-2", label: "图片 2", kind: "image" },
      { type: "text", text: " 和 " },
      { type: "mention", attachmentId: "img-3", label: "图片 3", kind: "image" },
    ];

    const afterRemove = removeAttachmentWithReindex(initial, segments, "img-1");
    expect(afterRemove.attachments.map((a) => `${a.id}:${a.index}`)).toEqual([
      "img-2:1",
      "img-3:2",
      "img-4:3",
      "img-5:4",
    ]);
    expect(afterRemove.segments).toEqual([
      { type: "text", text: "对比 " },
      { type: "mention", attachmentId: "img-2", label: "图片 1", kind: "image" },
      { type: "text", text: " 和 " },
      { type: "mention", attachmentId: "img-3", label: "图片 2", kind: "image" },
    ]);

    const serialized = serializeDraftForSend(afterRemove.segments, afterRemove.attachments, "/path/to/workspace");
    expect(serialized.text).toBe("对比 [图片 1] 和 [图片 2]");
    expect(serialized.displayText).toBe("对比 @图片 1 和 @图片 2");
    expect(serialized.images).toEqual([
      { mediaType: "image/png", data: "DATA-2", label: "[图片 1]" },
      { mediaType: "image/png", data: "DATA-3", label: "[图片 2]" },
      { mediaType: "image/png", data: "DATA-4", label: "[图片 3]" },
      { mediaType: "image/png", data: "DATA-5", label: "[图片 4]" },
    ]);

    const afterAppend = normalizeAttachments(afterRemove.attachments, [
      { id: "img-6", kind: "image", index: 1, name: "shot-6.png", mediaType: "image/png", data: "DATA-6" },
    ]);
    expect(afterAppend.at(-1)?.index).toBe(5);
  });

  it("omits anchor label for a single pathless image but keeps path anchor for a single disk image", () => {
    const pasted = serializeDraftForSend(
      [{ type: "text", text: "看看" }],
      [{ id: "p1", kind: "image", index: 1, name: "图片", mediaType: "image/png", data: "AAA" }],
      "/path/to/workspace",
    );
    expect(pasted.images).toEqual([{ mediaType: "image/png", data: "AAA" }]);

    const localFile = serializeDraftForSend(
      [{ type: "text", text: "看看" }],
      [
        {
          id: "d1",
          kind: "image",
          index: 1,
          name: "login.png",
          path: "/path/to/workspace/assets/login.png",
          mediaType: "image/png",
          data: "BBB",
        },
      ],
      "/path/to/workspace",
    );
    expect(localFile.images).toEqual([
      { mediaType: "image/png", data: "BBB", label: "[图片 1: assets/login.png]" },
    ]);
  });

  it("keeps queued prompt mentions aligned even when input attachments have gapped indices", () => {
    const gapped: AttachmentItem[] = [
      { id: "img-2", kind: "image", index: 2, name: "b.png", mediaType: "image/png", data: "BBB" },
      { id: "img-3", kind: "image", index: 3, name: "c.png", mediaType: "image/png", data: "CCC" },
    ];
    const segments: DraftSegment[] = [
      { type: "text", text: "只看 " },
      { type: "mention", attachmentId: "img-2", label: "图片 2", kind: "image" },
    ];
    const queued = prepareDraftForQueue(segments, gapped, "/path/to/workspace");
    expect(queued.promptText).toBe("只看 [图片 1]");
    expect(queued.attachments.map((a) => `${a.id}:${a.index}`)).toEqual(["img-2:1", "img-3:2"]);
  });

  it("parses image anchors safely and reconstructs inline image mentions on history reload", () => {
    expect(parseImageAnchor("[图片 1]")).toEqual({ index: 1 });
    expect(parseImageAnchor("[图片 2: assets/demo.png]")).toEqual({ index: 2, path: "assets/demo.png" });
    expect(parseImageAnchor("[Image 3]")).toEqual({ index: 3 });
    expect(parseImageAnchor("[图片 0]")).toBeNull();
    expect(parseImageAnchor("请看 [图片 1]")).toBeNull();

    type Block = { type: "text"; text: string } | { type: "image" };
    const getText = (b: Block) => (b.type === "text" ? b.text : null);
    const isImage = (b: Block) => b.type === "image";

    const multi: Block[] = [
      { type: "text", text: "[图片 1]" },
      { type: "text", text: "[图片 1]" },
      { type: "image" },
      { type: "text", text: "[图片 2]" },
      { type: "image" },
    ];
    expect(isImageAnchorBlockAt(multi, 0, getText, isImage)).toBe(false);
    expect(isImageAnchorBlockAt(multi, 1, getText, isImage)).toBe(true);
    expect(isImageAnchorBlockAt(multi, 3, getText, isImage)).toBe(true);

    const singleUserLiteral: Block[] = [{ type: "text", text: "[图片 1]" }, { type: "image" }];
    expect(isImageAnchorBlockAt(singleUserLiteral, 0, getText, isImage)).toBe(false);

    const singlePathAnchor: Block[] = [
      { type: "text", text: "[图片 1: assets/a.png]" },
      { type: "image" },
    ];
    expect(isImageAnchorBlockAt(singlePathAnchor, 0, getText, isImage)).toBe(true);

    const media = [
      { id: "hist-0", kind: "image" as const, index: 1, label: "图片 1" },
      { id: "hist-1", kind: "image" as const, index: 2, label: "图片 2" },
    ];
    const parsed = parseMarkdownQuotesToSegments(
      "参考 [图片 1] 和 [Image 2]，忽略越界 [图片 9]\n```\n[图片 1]\n```",
      media,
    );
    expect(parsed).toEqual([
      { type: "text", text: "参考 " },
      { type: "mention", attachmentId: "hist-0", label: "图片 1", kind: "image" },
      { type: "text", text: " 和 " },
      { type: "mention", attachmentId: "hist-1", label: "图片 2", kind: "image" },
      { type: "text", text: "，忽略越界 [图片 9]\n```\n[图片 1]\n```" },
    ]);
    expect(
      reindexAttachments([
        { id: "f1", kind: "code", index: 3, name: "a.ts" },
        { id: "i2", kind: "image", index: 2, name: "b.png" },
        { id: "v3", kind: "video", index: 4, name: "c.mp4" },
        { id: "i5", kind: "image", index: 5, name: "d.png" },
      ]),
    ).toEqual([
      { id: "f1", kind: "code", index: 1, name: "a.ts" },
      { id: "i2", kind: "image", index: 1, name: "b.png" },
      { id: "v3", kind: "video", index: 1, name: "c.mp4" },
      { id: "i5", kind: "image", index: 2, name: "d.png" },
    ]);
  });

  it("handles attachments without body text and mentions without paths", () => {
    const attachments: AttachmentItem[] = [
      { id: "f1", kind: "file", index: 1, name: "data.bin" },
      { id: "f2", kind: "code", index: 1, name: "main.ts", path: "/Users/demo/app/src/main.ts" },
    ];
    const onlyUnmentioned = serializeDraftForSend([], attachments, "/Users/demo/app");
    expect(onlyUnmentioned.text).toBe("[data.bin] @src/main.ts");
    expect(onlyUnmentioned.displayText).toBe("");

    const mentionedNoPath = serializeDraftForSend(
      [{ type: "mention", attachmentId: "f1", label: "data.bin", kind: "file" }],
      attachments,
      "/Users/demo/app",
    );
    expect(mentionedNoPath.text).toBe("@src/main.ts\n\n[data.bin]");
  });

  it("normalizes sequential indices per attachment kind", () => {
    const first = normalizeAttachments([], [
      { id: "i1", kind: "image", index: 1, name: "a.png" },
      { id: "v1", kind: "video", index: 1, name: "a.mp4" },
      { id: "i2", kind: "image", index: 1, name: "b.png" },
    ]);
    expect(first.map((x) => `${x.kind}:${x.index}`)).toEqual(["image:1", "video:1", "image:2"]);
    const second = normalizeAttachments(first, [
      { id: "i2", kind: "image", index: 1, name: "b.png" }, // duplicate id ignored
      { id: "i3", kind: "image", index: 1, name: "c.png" },
    ]);
    expect(second.map((x) => `${x.id}:${x.index}`)).toEqual(["i1:1", "v1:1", "i2:2", "i3:3"]);
  });

  it("appends, edits, removes, and takes queued prompts safely", () => {
    const empty: string[] = [];
    expect(appendQueuedPrompt(empty, "   ")).toBe(empty);

    const q1 = appendQueuedPrompt(empty, "  第一条  ");
    const q2 = appendQueuedPrompt(q1, "第二条");
    expect(q2).toEqual(["第一条", "第二条"]);

    expect(editQueuedPrompt(q2, 0, "  修改后的第一条 ")).toEqual(["修改后的第一条", "第二条"]);
    expect(editQueuedPrompt(q2, 0, "   ")).toEqual(["第二条"]);
    expect(editQueuedPrompt(q2, 5, "out of bounds")).toBe(q2);

    expect(removeQueuedPromptAt(q2, 0)).toEqual(["第二条"]);
    expect(removeQueuedPromptAt(q2, -1)).toBe(q2);

    expect(takeQueuedPromptAt(q2, 1)).toEqual({ prompt: "第二条", rest: ["第一条"] });
    expect(takeQueuedPromptAt(q2, 2)).toBeNull();
  });

  it("reconciles inline queue editing index when front item auto-drains", () => {
    const editing = { index: 1, original: "第二条" };
    expect(reconcileEditingQueueIndex(editing, ["第一条", "第二条", "第三条"])).toEqual(editing);
    // Front item auto-sent while user was editing index 1 -> shifts cleanly to index 0
    expect(reconcileEditingQueueIndex(editing, ["第二条", "第三条"])).toEqual({
      index: 0,
      original: "第二条",
    });
    // Target item disappeared completely -> cancels editing safely
    expect(reconcileEditingQueueIndex(editing, ["第三条"])).toBeNull();
    expect(reconcileEditingQueueIndex(null, ["第一条"])).toBeNull();
  });

  it("prepares composer drafts for queueing without duplicating inline mentions or leaking raw headers", () => {
    const attachments: AttachmentItem[] = [
      { id: "m1", kind: "code", index: 1, name: "app.ts", path: "/path/to/workspace/src/app.ts" },
      { id: "f1", kind: "doc", index: 1, name: "design spec.pdf", path: "/path/to/workspace/docs/design spec.pdf" },
      { id: "i1", kind: "image", index: 1, name: "shot.png", mediaType: "image/png", data: "IMG==" },
    ];
    const segments: DraftSegment[] = [
      { type: "text", text: "对比 " },
      { type: "mention", attachmentId: "m1", label: "app.ts", path: "/path/to/workspace/src/app.ts", kind: "code" },
      { type: "text", text: " 和新方案" },
    ];

    const prepared = prepareDraftForQueue(segments, attachments, "/path/to/workspace");
    expect(prepared.hasContent).toBe(true);
    expect(prepared.promptText).toBe("对比 @src/app.ts 和新方案");
    expect(prepared.attachments.map((a) => a.id)).toEqual(["f1", "i1"]);
    expect(prepared.images).toEqual([{ id: "i1", mediaType: "image/png", data: "IMG==" }]);

    const serialized = serializeQueuedPrompt(
      prepared.promptText,
      prepared.attachments,
      prepared.images,
      "/path/to/workspace",
    );
    expect(serialized.text).toBe('@"docs/design spec.pdf"\n\n对比 @src/app.ts 和新方案');
    expect(serialized.displayText).toBe("对比 @src/app.ts 和新方案");
    expect(serialized.localImages).toEqual([{ id: "i1", mediaType: "image/png", data: "IMG==" }]);
    expect(serialized.attachments.map((a) => a.id)).toEqual(["f1", "i1"]);
  });

  it("formats queued attachment summaries for images, files, and mixed attachments", () => {
    const img: AttachmentItem = { id: "i1", kind: "image", index: 1, name: "a.png", mediaType: "image/png", data: "AAA=" };
    const doc: AttachmentItem = { id: "f1", kind: "doc", index: 1, name: "spec.pdf", path: "/path/to/spec.pdf" };
    expect(formatQueuedAttachmentSummary([img])).toBe("[1 张图片]");
    expect(formatQueuedAttachmentSummary([img], "看截图")).toBe("[1 张图片] 看截图");
    expect(formatQueuedAttachmentSummary([doc])).toBe("[1 个文件]");
    expect(formatQueuedAttachmentSummary([doc], "看文档")).toBe("[1 个文件] 看文档");
    expect(formatQueuedAttachmentSummary([img, doc])).toBe("[2 个附件]");
    expect(formatQueuedAttachmentSummary([img, doc], "一起看")).toBe("[2 个附件] 一起看");
  });

  it("resolves composer submit mode cleanly for idle, running, blocked, btw, and image states", () => {
    // Idle: normal send
    expect(
      resolveComposerSubmitMode({
        running: false,
        blocked: false,
        canLaunch: true,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: false,
      }),
    ).toBe("send");

    // Idle + blocked by permission: disabled
    expect(
      resolveComposerSubmitMode({
        running: false,
        blocked: true,
        canLaunch: true,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: false,
      }),
    ).toBe("disabled");

    // Running: default submits into queue (even when permission is pending so user can queue & steer)
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: false,
        canLaunch: true,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: false,
      }),
    ).toBe("queue");
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: true,
        canLaunch: true,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: false,
      }),
    ).toBe("queue");

    // Running + empty: disabled
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: false,
        canLaunch: true,
        hasDraft: false,
        hasAttachments: false,
        hasImages: false,
        isBtw: false,
      }),
    ).toBe("disabled");

    // Running + images: queues message with image attachments
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: false,
        canLaunch: true,
        hasDraft: true,
        hasAttachments: true,
        hasImages: true,
        isBtw: false,
      }),
    ).toBe("queue");
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: false,
        canLaunch: true,
        hasDraft: false,
        hasAttachments: true,
        hasImages: true,
        isBtw: false,
      }),
    ).toBe("queue");

    // Running + /btw: still sends immediately to side chat
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: true,
        canLaunch: true,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: true,
      }),
    ).toBe("send");

    // Guard gate closed: disabled for normal drafts, send for /btw handoff/open
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: false,
        canLaunch: false,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: false,
      }),
    ).toBe("disabled");
    expect(
      resolveComposerSubmitMode({
        running: false,
        blocked: false,
        canLaunch: false,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: true,
      }),
    ).toBe("send");
    expect(
      resolveComposerSubmitMode({
        running: true,
        blocked: true,
        canLaunch: false,
        hasDraft: true,
        hasAttachments: false,
        hasImages: false,
        isBtw: true,
      }),
    ).toBe("send");
  });

  it("resolves composer permission mode for non-live tabs, live CLI transitions, and bypass", () => {
    // Non-live tab reflects selected tab.mode immediately even if chat.cliMode is still default
    expect(resolveComposerPermissionMode({ mode: "plan", cliMode: "default", live: false })).toBe("plan");
    expect(resolveComposerPermissionMode({ mode: "auto", cliMode: "default", live: false })).toBe("auto");
    expect(resolveComposerPermissionMode({ mode: "acceptEdits", cliMode: "default", live: false })).toBe("acceptEdits");
    expect(resolveComposerPermissionMode({ mode: "bypass", cliMode: "default", live: false })).toBe("bypass");

    // Live tab tracks CLI-driven transitions (e.g. ExitPlanMode approval returning to default)
    expect(resolveComposerPermissionMode({ mode: "plan", cliMode: "default", live: true })).toBe("default");
    expect(resolveComposerPermissionMode({ mode: "auto", cliMode: "auto", live: true })).toBe("auto");

    // UI bypass mode always stays bypass even though CLI runs in default + backend auto-allow
    expect(resolveComposerPermissionMode({ mode: "bypass", cliMode: "default", live: true })).toBe("bypass");
  });

  it("detects @ triggers at start, after whitespace, and after Chinese/punctuation while ignoring emails", () => {
    expect(matchComposerTrigger("@")).toEqual({ kind: "at", query: "", startOffset: 0, endOffset: 1 });
    expect(matchComposerTrigger("hello @app")).toEqual({ kind: "at", query: "app", startOffset: 6, endOffset: 10 });
    expect(matchComposerTrigger("帮我看下@")).toEqual({ kind: "at", query: "", startOffset: 4, endOffset: 5 });
    expect(matchComposerTrigger("帮我看下@图片1")).toEqual({ kind: "at", query: "图片1", startOffset: 4, endOffset: 8 });
    expect(matchComposerTrigger("对比(@src/App.tsx")).toEqual({ kind: "at", query: "src/App.tsx", startOffset: 3, endOffset: 15 });
    expect(matchComposerTrigger("a@b.com 和@logo")).toEqual({ kind: "at", query: "logo", startOffset: 9, endOffset: 14 });

    // Email-like tokens and doubled @ must not trigger
    expect(matchComposerTrigger("user@example.com")).toBeNull();
    expect(matchComposerTrigger("foo.bar@baz")).toBeNull();
    expect(matchComposerTrigger("foo_bar@")).toBeNull();
    expect(matchComposerTrigger("foo-bar@")).toBeNull();
    expect(matchComposerTrigger("@@")).toBeNull();

    // Slash commands only trigger when allowed at start of text
    expect(matchComposerTrigger("/compact", { allowSlash: true })).toEqual({
      kind: "slash",
      query: "compact",
      startOffset: 0,
      endOffset: 8,
    });
    expect(matchComposerTrigger("/compact", { allowSlash: false })).toBeNull();
  });

  it("matches attachments by compact labels, filenames, paths, and media keywords", () => {
    const img: AttachmentItem = {
      id: "i1",
      kind: "image",
      index: 1,
      name: "screenshot.png",
      path: "/path/to/workspace/assets/screenshot.png",
    };
    const file: AttachmentItem = {
      id: "f1",
      kind: "code",
      index: 1,
      name: "Composer.tsx",
      path: "/path/to/workspace/src/ui/Composer.tsx",
    };

    expect(matchesAttachmentQuery(img, "")).toBe(true);
    expect(matchesAttachmentQuery(img, "图片1")).toBe(true);
    expect(matchesAttachmentQuery(img, "图片")).toBe(true);
    expect(matchesAttachmentQuery(img, "1")).toBe(true);
    expect(matchesAttachmentQuery(img, "img")).toBe(true);
    expect(matchesAttachmentQuery(img, "image")).toBe(true);
    expect(matchesAttachmentQuery(img, "screen")).toBe(true);
    // Single letters shouldn't spuriously match "image" keyword
    expect(matchesAttachmentQuery(img, "m")).toBe(false);
    expect(matchesAttachmentQuery(file, "img")).toBe(false);
    expect(matchesAttachmentQuery(file, "src/ui")).toBe(true);
  });

  it("removes mention segments without leaving stray separator spaces or whitespace-only drafts", () => {
    const m1: DraftSegment = { type: "mention", attachmentId: "a1", label: "a.ts", kind: "code" };
    const m2: DraftSegment = { type: "mention", attachmentId: "a2", label: "b.ts", kind: "code" };

    // Single @ mention followed by auto-inserted trailing space -> collapses to empty
    expect(removeMentionSegments([m1, { type: "text", text: " " }], "a1")).toEqual([]);
    // Leading mention with trailing newline artifact -> collapses to empty
    expect(removeMentionSegments([m1, { type: "text", text: "\n" }], "a1")).toEqual([]);
    // Preserves surrounding text without double spaces
    expect(
      removeMentionSegments(
        [{ type: "text", text: "check " }, m1, { type: "text", text: " please" }],
        "a1",
      ),
    ).toEqual([{ type: "text", text: "check please" }]);
    expect(
      removeMentionSegments([{ type: "text", text: "check " }, m1, { type: "text", text: " " }], "a1"),
    ).toEqual([{ type: "text", text: "check " }]);
    // Removing one of two mentions keeps the remaining mention cleanly
    expect(
      removeMentionSegments(
        [m1, { type: "text", text: " " }, m2, { type: "text", text: " " }],
        "a1",
      ),
    ).toEqual([m2, { type: "text", text: " " }]);
    // Unmentioned attachment leaves user whitespace untouched
    const spaces: DraftSegment[] = [{ type: "text", text: "   " }];
    expect(removeMentionSegments(spaces, "a1")).toBe(spaces);
  });

  it("collapses leftover whitespace after deleting the last mention chip in the editor", () => {
    const m1: DraftSegment = { type: "mention", attachmentId: "a1", label: "a.ts", kind: "code" };

    expect(
      normalizeAfterEditorInput([m1, { type: "text", text: " " }], [{ type: "text", text: " " }]),
    ).toEqual([]);
    // Preserves user-typed non-whitespace text or intentional whitespace when no mention existed
    expect(
      normalizeAfterEditorInput(
        [{ type: "text", text: "hello " }, m1, { type: "text", text: " " }],
        [{ type: "text", text: "hello  " }],
      ),
    ).toEqual([{ type: "text", text: "hello  " }]);
    expect(normalizeAfterEditorInput([], [{ type: "text", text: " " }])).toEqual([
      { type: "text", text: " " },
    ]);
  });

  it("serializes single, multi-line, and interleaved multiple quote segments as Markdown blockquotes", () => {
    expect(normalizeQuotedText("  \n  hello world  \n  ")).toBe("hello world");
    expect(formatQuoteMarkdown("line 1\n\nline 2")).toBe("> line 1\n>\n> line 2");

    const segments: DraftSegment[] = [
      { type: "quote", id: "q1", text: "选项一：保持原字段名还是重命名？" },
      { type: "text", text: "保持原字段名。" },
      { type: "quote", id: "q2", text: "选项二：维持单数还是改复数？" },
      { type: "text", text: "维持单数。" },
    ];
    const result = serializeDraftForSend(segments, [], "/path/to/workspace");
    expect(result.text).toBe(
      "> 选项一：保持原字段名还是重命名？\n\n保持原字段名。\n\n> 选项二：维持单数还是改复数？\n\n维持单数。",
    );
    expect(result.displayText).toBe(result.text);

    // Consecutive quotes stay distinct blockquotes
    const consecutive = serializeDraftForSend(
      [
        { type: "quote", id: "q1", text: "第一点" },
        { type: "text", text: "\n" },
        { type: "quote", id: "q2", text: "第二点" },
        { type: "text", text: "这两条都同意" },
      ],
      [],
      "/path/to/workspace",
    );
    expect(consecutive.text).toBe("> 第一点\n\n> 第二点\n\n这两条都同意");

    // Mixed quote + image mention
    const mixed = serializeDraftForSend(
      [
        { type: "quote", id: "q1", text: "看这里的样式" },
        { type: "mention", attachmentId: "img1", label: "图片 1", kind: "image" },
        { type: "text", text: " 改成这样" },
      ],
      [{ id: "img1", kind: "image", index: 1, name: "shot.png", mediaType: "image/png", data: "AAA" }],
      "/path/to/workspace",
    );
    expect(mixed.text).toBe("> 看这里的样式\n\n[图片 1] 改成这样");
    expect(mixed.displayText).toBe("> 看这里的样式\n\n@图片 1 改成这样");
  });

  it("appends, removes, and round-trip parses Markdown quote blocks cleanly", () => {
    expect(inlineQuotePreview("  第一行\n\n  第二行  ")).toBe("第一行 第二行");

    const s1 = appendQuoteSegment([], "  第一句  ", "q1");
    expect(s1).toEqual([
      { type: "quote", id: "q1", text: "第一句" },
      { type: "text", text: " " },
    ]);

    const s2 = appendQuoteSegment(
      [{ type: "text", text: "关于" }],
      "第二句",
      "q2",
    );
    expect(s2).toEqual([
      { type: "text", text: "关于" },
      { type: "quote", id: "q2", text: "第二句" },
      { type: "text", text: " " },
    ]);

    expect(removeQuoteSegment(s1, "q1")).toEqual([]);
    expect(
      removeQuoteSegment(
        [
          { type: "text", text: "请看 " },
          { type: "quote", id: "q1", text: "中间引用" },
          { type: "text", text: " 改成这样" },
        ],
        "q1",
      ),
    ).toEqual([{ type: "text", text: "请看 改成这样" }]);

    // Leading space right after an inline quote is trimmed cleanly when serialized to Markdown
    expect(
      serializeDraftForSend(
        [
          { type: "text", text: "关于" },
          { type: "quote", id: "q1", text: "原句" },
          { type: "text", text: " 我同意" },
        ],
        [],
        "/path/to/workspace",
      ).text,
    ).toBe("关于\n\n> 原句\n\n我同意");

    // Round-trip history parsing ignores fenced code blocks containing `>`
    const parsed = parseMarkdownQuotesToSegments(
      "> 第一行\n>\n> 第二行\n\n回复一\n\n> 第三行\n\n```\n> code quote\n```",
    );
    expect(parsed).toEqual([
      { type: "quote", id: "parsed-quote-1", text: "第一行\n\n第二行" },
      { type: "text", text: "回复一" },
      { type: "quote", id: "parsed-quote-2", text: "第三行" },
      { type: "text", text: "```\n> code quote\n```" },
    ]);

    expect(parseMarkdownQuotesToSegments("普通文本")).toEqual([{ type: "text", text: "普通文本" }]);
  });

  it("splits quote previews along Unicode grapheme boundaries for responsive middle ellipsis", () => {
    // Empty and short strings stay unsplit
    expect(splitQuotePreview("")).toEqual({ start: "", end: "" });
    expect(splitQuotePreview("   \n\t  ")).toEqual({ start: "", end: "" });
    expect(splitQuotePreview("  hi  ")).toEqual({ start: "hi", end: "" });
    expect(splitQuotePreview("hello")).toEqual({ start: "hello", end: "" });
    expect(splitQuotePreview("确认一下")).toEqual({ start: "确认一下", end: "" });

    // Longer English & multiline strings collapse whitespace and preserve exact concatenation
    const english = "  Refactor quote chip preview\n\nto support responsive middle ellipsis  ";
    const englishParts = splitQuotePreview(english);
    expect(englishParts.start.length).toBeGreaterThan(0);
    expect(englishParts.end.length).toBeGreaterThan(0);
    expect(englishParts.end.startsWith(" ")).toBe(false);
    expect(englishParts.start + englishParts.end).toBe(inlineQuotePreview(english));

    // Leading space at the split boundary stays on `start` so `end` never begins with a space
    const spaceBoundary = splitQuotePreview("abcdefghij xyzab");
    expect(spaceBoundary).toEqual({ start: "abcdefghij ", end: "xyzab" });
    expect(spaceBoundary.start + spaceBoundary.end).toBe("abcdefghij xyzab");

    // Longer CJK quote reserves a balanced suffix (~5 wide chars)
    const chinese = "而且引用的样式希望改成中间省略，不要末尾省略，侧边聊天也要保持统一";
    const chineseParts = splitQuotePreview(chinese);
    expect(chineseParts.start + chineseParts.end).toBe(chinese);
    expect(chineseParts.end).toBe("要保持统一");
    expect(chineseParts.start).toBe("而且引用的样式希望改成中间省略，不要末尾省略，侧边聊天也");

    // Unicode grapheme safety: ZWJ sequences, flags, combining marks, skin tone modifiers
    const zwj = "前置文本测试内容🎉🚀👨‍👩‍👧‍👦🔥💡🎯🎨";
    const zwjParts = splitQuotePreview(zwj);
    expect(zwjParts.start + zwjParts.end).toBe(zwj);
    // 5th grapheme from the right is the entire ZWJ family cluster, kept intact
    expect(zwjParts.end).toBe("👨‍👩‍👧‍👦🔥💡🎯🎨");
    expect(zwjParts.start).toBe("前置文本测试内容🎉🚀");

    const zwjAtSplitLeft = "前置文本测试内容🎉👨‍👩‍👧‍👦🚀🔥💡🎯🎨";
    const zwjLeftParts = splitQuotePreview(zwjAtSplitLeft);
    expect(zwjLeftParts.start + zwjLeftParts.end).toBe(zwjAtSplitLeft);
    expect(zwjLeftParts.start.endsWith("👨‍👩‍👧‍👦")).toBe(true);
    expect(zwjLeftParts.end).toBe("🚀🔥💡🎯🎨");

    const flags = "国家标志测试数据🇨🇳🇺🇸🇯🇵🇬🇧";
    const flagsParts = splitQuotePreview(flags);
    expect(flagsParts.start + flagsParts.end).toBe(flags);
    expect(flagsParts.end).toBe("🇨🇳🇺🇸🇯🇵🇬🇧");

    const flagsLong = "国家标志测试数据展示区🇨🇳🇺🇸🇯🇵🇬🇧";
    const flagsLongParts = splitQuotePreview(flagsLong);
    expect(flagsLongParts.start + flagsLongParts.end).toBe(flagsLong);
    expect(flagsLongParts.end).toBe("区🇨🇳🇺🇸🇯🇵🇬🇧");

    const combining = `preview prefix ${"e\u0301".repeat(8)}`;
    const combiningParts = splitQuotePreview(combining);
    expect(combiningParts.start + combiningParts.end).toBe(combining);
    expect(combiningParts.end.startsWith("\u0301")).toBe(false);

    const skinTones = "手势测试内容👍🏽👏🏽🙌🏽👌🏽";
    const skinParts = splitQuotePreview(skinTones);
    expect(skinParts.start + skinParts.end).toBe(skinTones);
    expect(skinParts.end).toBe("👍🏽👏🏽🙌🏽👌🏽");
  });

  it("strips leading /btw prefix from structured segments while preserving mentions and quotes", () => {
    expect(stripBtwPrefixFromSegments([])).toBeNull();
    expect(stripBtwPrefixFromSegments([{ type: "text", text: "/btwfoo hi" }])).toBeNull();
    expect(
      stripBtwPrefixFromSegments([
        { type: "text", text: "/btw" },
        { type: "text", text: "foo" },
      ]),
    ).toBeNull();
    expect(
      stripBtwPrefixFromSegments([
        { type: "text", text: "/btw" },
        { type: "mention", attachmentId: "a1", label: "a.ts", path: "/w/a.ts", kind: "code" },
      ]),
    ).toEqual([
      { type: "mention", attachmentId: "a1", label: "a.ts", path: "/w/a.ts", kind: "code" },
    ]);
    expect(
      stripBtwPrefixFromSegments([
        { type: "text", text: "/btw" },
        { type: "quote", id: "q1", text: "quoted" },
        { type: "text", text: " " },
      ]),
    ).toEqual([{ type: "quote", id: "q1", text: "quoted" }]);
    expect(
      stripBtwPrefixFromSegments([
        { type: "quote", id: "q1", text: "quoted" },
        { type: "text", text: "/btw hi" },
      ]),
    ).toBeNull();

    expect(stripBtwPrefixFromSegments([{ type: "text", text: "/btw" }])).toEqual([]);
    expect(stripBtwPrefixFromSegments([{ type: "text", text: "  /btw   " }])).toEqual([]);
    expect(stripBtwPrefixFromSegments([{ type: "text", text: "/btw hello  " }])).toEqual([
      { type: "text", text: "hello" },
    ]);
    expect(
      stripBtwPrefixFromSegments([
        { type: "text", text: "/btw" },
        { type: "text", text: "   " },
        { type: "mention", attachmentId: "a1", label: "a.ts", path: "/w/a.ts", kind: "code" },
        { type: "text", text: " explain" },
      ]),
    ).toEqual([
      { type: "mention", attachmentId: "a1", label: "a.ts", path: "/w/a.ts", kind: "code" },
      { type: "text", text: " explain" },
    ]);
    expect(
      stripBtwPrefixFromSegments([
        { type: "text", text: "  /btw\n" },
        { type: "quote", id: "q1", text: "line 1" },
        { type: "text", text: " " },
      ]),
    ).toEqual([{ type: "quote", id: "q1", text: "line 1" }]);
  });

  it("collapses long pasted text, formats labels, serializes verbatim, expands, and removes cleanly", () => {
    const shortText = "line1\nline2\nline3";
    const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    const longSingleLine = "x".repeat(1000);

    expect(shouldCollapsePastedText("")).toBe(false);
    expect(shouldCollapsePastedText(shortText)).toBe(false);
    expect(shouldCollapsePastedText(tenLines)).toBe(true);
    expect(shouldCollapsePastedText(longSingleLine)).toBe(true);

    expect(countTextLines(tenLines)).toBe(10);
    expect(pasteChipLabel(tenLines)).toBe("已粘贴 · 10 行");
    expect(pasteChipLabel(longSingleLine)).toBe("已粘贴 · 1000 字");

    const mixed: DraftSegment[] = [
      { type: "text", text: "请帮我分析：" },
      { type: "paste", id: "p1", text: tenLines },
      { type: "text", text: " 为什么报错" },
    ];
    expect(hasDraftSegmentsContent(mixed)).toBe(true);
    expect(segmentsToPlainText(mixed)).toBe(`请帮我分析：${tenLines} 为什么报错`);
    expect(serializeDraftForSend(mixed, [], "/path/to/workspace").text).toBe(
      `请帮我分析：${tenLines} 为什么报错`,
    );

    const expanded = expandPasteSegment(mixed, "p1");
    expect(expanded).not.toBeNull();
    expect(expanded?.segments).toEqual([
      { type: "text", text: `请帮我分析：${tenLines} 为什么报错` },
    ]);
    expect(expanded?.expandedSegmentIndex).toBe(0);
    expect(expanded?.expandedStartOffset).toBe("请帮我分析：".length);
    expect(expanded?.expandedEndOffset).toBe("请帮我分析：".length + tenLines.length);

    // Removing the only paste chip plus trailing space (ASCII or WebKit NBSP) collapses to empty.
    expect(
      removePasteSegment(
        [
          { type: "paste", id: "p1", text: tenLines },
          { type: "text", text: "\u00A0" },
        ],
        "p1",
      ),
    ).toEqual([]);
    expect(
      expandPasteSegment(
        [
          { type: "paste", id: "p1", text: tenLines },
          { type: "text", text: "\u00A0" },
        ],
        "p1",
      )?.segments,
    ).toEqual([{ type: "text", text: tenLines }]);
    expect(shouldCollapsePastedText("\n\n\n\n\n\n\n\n\n\n\n\n")).toBe(false);
    expect(shouldCollapsePastedText(" ".repeat(1200))).toBe(false);

    // Fast helpers match full semantics without scanning huge text unnecessarily.
    expect(hasBtwPrefixInSegments([{ type: "text", text: "  /btw " + longSingleLine }])).toBe(true);
    expect(hasBtwPrefixInSegments([{ type: "text", text: "/btw" }, { type: "paste", id: "p1", text: tenLines }])).toBe(true);
    expect(hasBtwPrefixInSegments([{ type: "text", text: "/btwx " + longSingleLine }])).toBe(false);
    expect(hasBtwPrefixInSegments([{ type: "paste", id: "p1", text: "/btw hi" }])).toBe(false);

    expect(
      segmentsStructurallyEqual(
        [{ type: "paste", id: "p1", text: tenLines }],
        [{ type: "paste", id: "p1", text: tenLines }],
      ),
    ).toBe(true);
    expect(
      segmentsStructurallyEqual(
        [{ type: "paste", id: "p1", text: tenLines }],
        [{ type: "paste", id: "p2", text: tenLines }],
      ),
    ).toBe(false);
  });

  it("formats, parses, appends, removes, and serializes codeRef segments cleanly", () => {
    const ref = {
      path: "/path/to/workspace/src/main/java/com/example/RuleChecker.java",
      startLine: 915,
      endLine: 923,
    };
    expect(formatCodeRefRange(915, 923)).toBe("915-923");
    expect(formatCodeRefRange(42, 42)).toBe("42");
    expect(formatCodeRefText(ref.path, ref.startLine, ref.endLine)).toBe(
      "/path/to/workspace/src/main/java/com/example/RuleChecker.java:915-923",
    );
    expect(formatCodeRefLabel(ref.path, ref.startLine, ref.endLine)).toEqual({
      fileName: "RuleChecker.java",
      lineRange: "915-923",
      label: "RuleChecker.java:915-923",
    });
    expect(formatCodeRefLabel("/path/to/App.tsx", 7, 7)).toEqual({
      fileName: "App.tsx",
      lineRange: "7",
      label: "App.tsx:7",
    });

    // Token parsing: absolute, relative, ~/, #L syntax, inverted range, and rejections
    expect(
      parseCodeReferenceToken("/path/to/workspace/src/RuleChecker.java:915-923"),
    ).toEqual({
      path: "/path/to/workspace/src/RuleChecker.java",
      startLine: 915,
      endLine: 923,
    });
    expect(parseCodeReferenceToken("src/ui/Composer.tsx:42")).toEqual({
      path: "src/ui/Composer.tsx",
      startLine: 42,
      endLine: 42,
    });
    expect(parseCodeReferenceToken("~/project/src/index.ts#L10-L20")).toEqual({
      path: "~/project/src/index.ts",
      startLine: 10,
      endLine: 20,
    });
    expect(parseCodeReferenceToken("src/App.tsx:30-10")).toBeNull();
    expect(parseCodeReferenceToken("https://example.com/a.ts:10-20")).toBeNull();
    expect(parseCodeReferenceToken("12:34")).toBeNull();
    expect(parseCodeReferenceToken("localhost:3000")).toBeNull();
    expect(parseCodeReferenceToken("no-line-number.ts")).toBeNull();

    // Mixed text parsing (preserves surrounding prose and skips fenced code blocks)
    let idSeq = 0;
    const parsed = parseTextWithCodeRefsToSegments(
      "请看 /path/to/workspace/src/RuleChecker.java:915-923 和 src/App.tsx:12，不要改：\n```\n/path/to/ignored.ts:1-5\n```",
      () => `cr-${++idSeq}`,
    );
    expect(parsed).toEqual([
      { type: "text", text: "请看 " },
      {
        type: "codeRef",
        id: "cr-1",
        path: "/path/to/workspace/src/RuleChecker.java",
        startLine: 915,
        endLine: 923,
      },
      { type: "text", text: " 和 " },
      { type: "codeRef", id: "cr-2", path: "src/App.tsx", startLine: 12, endLine: 12 },
      { type: "text", text: "，不要改：\n```\n/path/to/ignored.ts:1-5\n```" },
    ]);

    // Append, serialize, reload via parseMarkdownQuotesToSegments, and remove
    const appended = appendCodeRefSegment(
      [{ type: "text", text: "请检查" }],
      { id: "cr-10", ...ref },
    );
    expect(appended).toEqual([
      { type: "text", text: "请检查 " },
      { type: "codeRef", id: "cr-10", ...ref },
      { type: "text", text: " " },
    ]);
    expect(hasDraftSegmentsContent(appended)).toBe(true);
    // Inside workspace cwd -> serialized relative to workspace; outside cwd -> stays absolute
    const serialized = serializeDraftForSend(appended, [], "/path/to/workspace");
    expect(serialized.text).toBe(
      "请检查 src/main/java/com/example/RuleChecker.java:915-923",
    );
    const serializedExternal = serializeDraftForSend(appended, [], "/other/workspace");
    expect(serializedExternal.text).toBe(
      "请检查 /path/to/workspace/src/main/java/com/example/RuleChecker.java:915-923",
    );

    const reloaded = parseMarkdownQuotesToSegments(serialized.text);
    expect(reloaded.some((s) => s.type === "codeRef" && s.startLine === 915 && s.endLine === 923)).toBe(
      true,
    );

    expect(
      removeCodeRefSegment(
        [
          { type: "codeRef", id: "cr-10", ...ref },
          { type: "text", text: " " },
        ],
        "cr-10",
      ),
    ).toEqual([]);
  });
});
