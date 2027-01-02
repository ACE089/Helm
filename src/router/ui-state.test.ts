import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Exchange, Job } from "./ledger";
import { computeTranscriptAutoScroll, resolveLeavingReport, shouldHandleRouterEscape } from "./Panel";
import { ConversationRow, isReferenceAvailable, Report } from "./Results";
import { isAllStoppedBatch, summarizeBatchJobs, summarizeCollapsedRouter } from "./ui-state";

const makeJob = (id: string, status: Job["status"], extra: Partial<Job> = {}): Job => ({
  id,
  operation: `ex-1/${id}`,
  harness: "codex",
  title: `Task ${id}`,
  cwd: "/path/to/workspace",
  message: `Run ${id}`,
  status,
  ...extra,
});

describe("summarizeBatchJobs", () => {
  it("tallies queued, waiting, running, pending, done, error, and terminal states", () => {
    const summary = summarizeBatchJobs([
      { status: "done" },
      { status: "done" },
      { status: "error" },
      { status: "pending" },
      { status: "running" },
      { status: "queued" },
      { status: "waiting" },
      { status: "cancelled" },
    ]);
    expect(summary).toMatchObject({
      total: 8,
      done: 2,
      error: 1,
      pending: 1,
      running: 1,
      queued: 2,
      stopped: 1,
      donePct: 25,
      errorPct: 13,
      pendingPct: 13,
      runningPct: 13,
    });
  });

  it("handles empty batches without dividing by zero", () => {
    expect(summarizeBatchJobs([])).toMatchObject({
      total: 0,
      donePct: 0,
      errorPct: 0,
    });
  });
});

describe("summarizeCollapsedRouter", () => {
  it("prioritizes pending > busy/running > queued > proposal > latest error", () => {
    expect(
      summarizeCollapsedRouter({
        busy: "ex-1",
        entries: [{ jobs: [makeJob("a", "running"), makeJob("b", "pending")] }],
      }),
    ).toEqual({ tone: "pending", pulse: true, labelKey: "待处理" });

    expect(
      summarizeCollapsedRouter({
        busy: undefined,
        entries: [{ jobs: [makeJob("a", "waiting")] }],
      }),
    ).toEqual({ tone: "running", pulse: false, labelKey: "排队中" });

    expect(
      summarizeCollapsedRouter({
        busy: undefined,
        entries: [
          { error: "old failure", jobs: [] },
          { jobs: [makeJob("a", "done")] },
        ],
      }),
    ).toEqual({ tone: null, pulse: false });

    expect(
      summarizeCollapsedRouter({
        busy: undefined,
        entries: [{ jobs: [makeJob("a", "error")] }],
      }),
    ).toEqual({ tone: "error", pulse: false, labelKey: "异常" });
  });
});

describe("isReferenceAvailable", () => {
  const liveSession = {
    id: "live-1",
    harness: "claude" as const,
    cwd: "/path/to/app",
    path: "/path/to/app/live-1.jsonl",
    projectName: "app",
    title: "Alive Session",
    modifiedAtMs: Date.now(),
  };

  it("treats references as available before boot and flags missing sessions after boot", () => {
    const aliveRef = { id: "a", harness: "claude" as const, cwd: "/path/to/app", title: "Alive", nativeId: "live-1" };
    const staleRef = { id: "b", harness: "claude" as const, cwd: "/path/to/app", title: "Gone", nativeId: "gone-99" };

    expect(isReferenceAvailable(staleRef, { booted: false, sessions: [], tabs: {} })).toBe(true);
    expect(isReferenceAvailable(aliveRef, { booted: true, sessions: [liveSession], tabs: {} })).toBe(true);
    expect(isReferenceAvailable(staleRef, { booted: true, sessions: [liveSession], tabs: {} })).toBe(false);
  });

  it("keeps non-Claude references available while their harness session list has not finished initial loading", () => {
    const codexRef = { id: "c", harness: "codex" as const, cwd: "/path/to/app", title: "Codex Task", nativeId: "codex-1" };
    const agyRef = { id: "g", harness: "antigravity" as const, cwd: "/path/to/app", title: "AGY Task", nativeId: "agy-1" };
    const claudeStaleRef = { id: "b", harness: "claude" as const, cwd: "/path/to/app", title: "Gone", nativeId: "gone-99" };
    const codexSession = { ...liveSession, id: "codex-1", harness: "codex" as const };

    // Only Claude completed its first load; Codex and Antigravity are still loading.
    const loadingState = {
      booted: true,
      sessionsLoaded: { claude: true },
      sessions: [liveSession],
      tabs: {},
    };
    expect(isReferenceAvailable(claudeStaleRef, loadingState)).toBe(false);
    expect(isReferenceAvailable(codexRef, loadingState)).toBe(true);
    expect(isReferenceAvailable(agyRef, loadingState)).toBe(true);
    expect(isReferenceAvailable(codexRef, { ...loadingState, sessions: [liveSession, codexSession] })).toBe(true);

    // Explicitly false also stays available.
    expect(isReferenceAvailable(codexRef, { ...loadingState, sessionsLoaded: { claude: true, codex: false } })).toBe(true);

    // Once Codex completes initial loading, missing Codex sessions are flagged while Antigravity stays available.
    const codexLoadedState = {
      booted: true,
      sessionsLoaded: { claude: true, codex: true },
      sessions: [liveSession],
      tabs: {},
    };
    expect(isReferenceAvailable(codexRef, codexLoadedState)).toBe(false);
    expect(isReferenceAvailable(agyRef, codexLoadedState)).toBe(true);

    // Once Antigravity completes initial loading, missing Antigravity sessions are flagged.
    expect(
      isReferenceAvailable(agyRef, { ...codexLoadedState, sessionsLoaded: { claude: true, codex: true, antigravity: true } }),
    ).toBe(false);
  });
});

describe("shouldHandleRouterEscape", () => {
  const esc = (patch: Partial<KeyboardEvent> = {}) => ({
    key: "Escape",
    defaultPrevented: false,
    isComposing: false,
    keyCode: 27,
    ...patch,
  });
  const el = (inert: boolean) => ({ closest: (sel: string) => (inert && sel === "[inert]" ? {} : null) }) as unknown as Element;
  const doc = (blockers: Element[]) => ({ querySelectorAll: () => blockers }) as unknown as ParentNode;

  it("blocks Escape when settings are open, section is inert, or an active overlay/menu exists", () => {
    expect(shouldHandleRouterEscape(esc(), el(false), false, doc([]))).toBe(true);
    expect(shouldHandleRouterEscape(esc(), el(false), true, doc([]))).toBe(false);
    expect(shouldHandleRouterEscape(esc(), el(true), false, doc([]))).toBe(false);
    expect(shouldHandleRouterEscape(esc({ defaultPrevented: true }), el(false), false, doc([]))).toBe(false);
    expect(shouldHandleRouterEscape(esc({ isComposing: true }), el(false), false, doc([]))).toBe(false);
    expect(shouldHandleRouterEscape(esc({ key: "Enter" }), el(false), false, doc([]))).toBe(false);
    expect(shouldHandleRouterEscape(esc(), el(false), false, doc([el(false)]))).toBe(false);
    // Blockers hidden inside an inert subtree should not block the active RouterPanel.
    expect(shouldHandleRouterEscape(esc(), el(false), false, doc([el(true)]))).toBe(true);
  });
});

describe("Transcript report return helpers", () => {
  it("preserves scroll position and readingStart when leaving a report with follow=true", () => {
    const win = { first: "a", last: "z" };
    const plan = resolveLeavingReport(
      { scrollTop: 240, win, follow: true, readingStart: true },
      win,
    );
    expect(plan).toEqual({
      follow: true,
      readingStart: true,
      pendingRestoreScroll: null,
      restoreScrollTop: 240,
      skipAutoScroll: true,
      nextWin: null,
    });

    // The auto-scroll effect in the same commit must skip overriding scrollTop once.
    const firstCommit = computeTranscriptAutoScroll({
      skipAutoScroll: plan.skipAutoScroll,
      follow: plan.follow,
      hasSelected: false,
      hasPending: false,
    });
    expect(firstCommit).toEqual({
      nextSkipAutoScroll: false,
      shouldApplyFollowScroll: false,
      shouldScrollToBottomForPending: false,
    });

    // Subsequent updates resume auto-following normally.
    const nextCommit = computeTranscriptAutoScroll({
      skipAutoScroll: firstCommit.nextSkipAutoScroll,
      follow: plan.follow,
      hasSelected: false,
      hasPending: false,
    });
    expect(nextCommit).toEqual({
      nextSkipAutoScroll: false,
      shouldApplyFollowScroll: true,
      shouldScrollToBottomForPending: false,
    });
  });

  it("defers scroll restoration when the window range changed and preserves follow=false history browsing", () => {
    const savedWin = { first: "m1", last: "m20" };
    const currentWin = { first: "m10", last: "m30" };
    expect(
      resolveLeavingReport({ scrollTop: 120, win: savedWin, follow: false, readingStart: false }, currentWin),
    ).toEqual({
      follow: false,
      readingStart: false,
      pendingRestoreScroll: 120,
      restoreScrollTop: null,
      skipAutoScroll: true,
      nextWin: savedWin,
    });
  });
});

describe("isAllStoppedBatch", () => {
  it("returns true only for multi-job batches where every job is stopped/cancelled/removed", () => {
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }]))).toBe(false);
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }, { status: "cancelled" }, { status: "removed" }]))).toBe(true);
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }, { status: "done" }]))).toBe(false);
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }, { status: "running" }]))).toBe(false);
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }, { status: "queued" }]))).toBe(false);
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }, { status: "error" }]))).toBe(false);
    expect(isAllStoppedBatch(summarizeBatchJobs([{ status: "stopped" }, { status: "pending" }]))).toBe(false);
  });
});

describe("Router Results rendering", () => {
  it("shows a preview with delivery status in the transcript and report, including stopped turns", () => {
    const row: Exchange = {
      id: "example", at: 1, harness: "codex", prompt: "检查", answer: "", refs: [], jobs: [],
      images: [{ id: "screen", mediaType: "image/png", data: "c2NyZWVu" }],
    };
    const render = () => renderToStaticMarkup(createElement(ConversationRow, { row }));
    expect(render()).toContain("正在发给 Router");
    row.finished = true;
    row.error = "已停止";
    expect(render()).toContain("未发给 Router");
    row.imageDelivery = "sending";
    expect(render()).toContain("发送结果未确认");
    expect(render()).not.toContain("已发给 Router");
    row.imageDelivery = "sent";
    for (const html of [render(), renderToStaticMarkup(createElement(Report, { row }))]) {
      expect(html).toContain("已发给 Router");
      expect(html).toContain('src="data:image/png;base64,c2NyZWVu"');
      expect(html).toContain('alt="图片 1"');
    }
    const scheduledHtml = renderToStaticMarkup(createElement(ConversationRow, {
      row: {
        ...row,
        images: undefined,
        scheduledAttachmentCount: 1,
        proposals: [{
          target: { id: "s1", harness: "codex", title: "app", cwd: "/path/to/app" },
          message: "检查截图",
          create: true,
          schedule: { frequency: "daily", time: "09:00" },
          attachments: [{ id: "screen", kind: "image", index: 1, name: "screen.png", mediaType: "image/png", data: "c2NyZWVu" }],
        }],
      },
    }));
    expect(scheduledHtml).toContain("1 个定时附件，未发给 Router");
    expect(scheduledHtml).toContain("justify-start");
  });

  it("renders distinct broken links and multi-status batch summaries with error callouts", () => {
    const row: Exchange = {
      id: "ex-1",
      at: Date.now(),
      harness: "claude",
      prompt: "检查多任务进度",
      answer: "请看 [[session:missing-inline]] 和 [[session:alive-ref]]\n\n[[session:missing-block]]\n\n[[session:alive-ref]]",
      refs: [
        { id: "alive-ref", harness: "claude", cwd: "/path/to/app", title: "Alive Session", nativeId: "live-1" },
      ],
      jobs: [
        makeJob("j1", "done", { nativeId: "live-1", harness: "claude", cwd: "/path/to/app", result: "All green" }),
        makeJob("j2", "error", { nativeId: "gone-99", result: "Network timeout" }),
        makeJob("j3", "queued", { nativeId: "live-1", harness: "claude", cwd: "/path/to/app" }),
        makeJob("j4", "pending", { nativeId: "live-1", harness: "claude", cwd: "/path/to/app" }),
      ],
      finished: true,
    };

    const html = renderToStaticMarkup(createElement(ConversationRow, { row }));
    expect(html).toContain("引用已失效");
    expect(html).toContain("border-dashed");
    expect(html).toContain("Alive Session");
    expect(html).toContain("已返回 1");
    expect(html).toContain("异常");
    expect(html).toContain("待处理");
    expect(html).toContain("排队中");
    expect(html).toContain("Network timeout");
    expect(html).toContain("text-danger");

    const reportHtml = renderToStaticMarkup(createElement(Report, { row }));
    expect(reportHtml).toContain("helm-alert--accent");
    expect(reportHtml).toContain('data-tone="danger"');
    expect(reportHtml).toContain("Network timeout");
  });

  it("renders the stopped count in batch headers when all jobs are stopped, cancelled, or removed", () => {
    const row: Exchange = {
      id: "ex-stopped",
      at: Date.now(),
      harness: "claude",
      prompt: "批量中断测试",
      answer: "",
      refs: [],
      jobs: [
        makeJob("s1", "stopped"),
        makeJob("s2", "cancelled"),
        makeJob("s3", "removed"),
      ],
      finished: true,
    };
    const html = renderToStaticMarkup(createElement(ConversationRow, { row }));
    expect(html).toContain("已派发 3 项");
    expect(html).toContain("已中断 3");
  });
});
