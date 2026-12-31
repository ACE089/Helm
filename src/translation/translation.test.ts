import { afterEach, describe, expect, it, vi } from "vitest";
import { bridge, type ProviderProfile } from "../bridge";
import { defaultTranslation, destination, planTranslationTarget, readTranslation, translationModels, translationTarget, type TranslationTarget } from "./config";
import { analyzeTextForTarget, peekCachedPlanTranslation, planNeedsTranslation, translatePlan } from "./plan";
import { joinSegments, prepare, splitSegments } from "./segments";
import { peekCachedTranslation, resetTranslationStateForTests, TranslationStream } from "./stream";

vi.mock("../bridge", () => ({
  bridge: { translateThinking: vi.fn(), cancelTranslation: vi.fn(async () => {}) },
}));

const translate = vi.mocked(bridge.translateThinking);
const bing: TranslationTarget = { provider: "bing", targetLanguage: "zh-CN" };
const google: TranslationTarget = { provider: "google", targetLanguage: "zh-CN" };
const apple: TranslationTarget = { provider: "apple", targetLanguage: "zh-CN" };

afterEach(() => {
  resetTranslationStateForTests();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("translation settings", () => {
  it("requires explicit enablement and approval of the actual recipient", () => {
    expect(translationTarget(readTranslation())).toBeNull();
    expect(readTranslation({ enabled: true })).toEqual(defaultTranslation);
    const settings = { ...defaultTranslation, enabled: true, provider: "bing" as const };
    expect(translationTarget(settings)).toBeNull();
    vi.stubGlobal("navigator", { language: "en-GB" });
    expect(translationTarget({ ...settings, approvedDestination: "bing" })?.targetLanguage).toBe("en");
    expect(translationTarget({ ...settings, approvedDestination: "google" })).toBeNull();
    expect(translationTarget({ ...settings, provider: "apple" })?.provider).toBe("apple");
  });

  it("binds approval to a saved profile and host; removed profiles and models fail closed", () => {
    const profile = { id: "p1", host: "example.com", model: "small", opusModel: "large", haikuModel: "small" } as ProviderProfile;
    const settings = { enabled: true, planEnabled: true, provider: "custom", targetLanguage: "ja", profileId: "p1", model: "small" } as const;
    expect(translationModels(profile)).toEqual(["small", "large"]);
    const approved = { ...settings, approvedDestination: destination(settings, profile)! };
    expect(translationTarget(approved, profile)).toEqual({
      provider: "custom", profileHost: profile.host, profileId: "p1", model: "small", targetLanguage: "ja",
    });
    expect(translationTarget(approved)).toBeNull();
    expect(translationTarget(approved, { ...profile, host: "other.example.com" })).toBeNull();
    expect(translationTarget({ ...approved, model: "missing" }, profile)).toBeNull();
    expect(planTranslationTarget(settings, profile)).toEqual({
      provider: "custom", profileHost: profile.host, profileId: "p1", model: "small", targetLanguage: "ja",
    });
    expect(planTranslationTarget(settings)).toBeNull();
  });

  it("decouples thinking and plan toggles, defaults plan to Google, and migrates untouched legacy defaults", () => {
    expect(defaultTranslation).toEqual({
      enabled: false,
      planEnabled: true,
      provider: "google",
      targetLanguage: "auto",
    });
    // Untouched legacy settings stored { enabled: false, provider: "apple" } without planEnabled.
    expect(readTranslation({ enabled: false, provider: "apple", targetLanguage: "auto" })).toEqual({
      enabled: false,
      planEnabled: true,
      provider: "google",
      targetLanguage: "auto",
      profileId: undefined,
      model: undefined,
      approvedDestination: undefined,
    });
    // Active legacy thinking users keep their chosen provider while gaining plan translation.
    expect(readTranslation({ enabled: true, provider: "apple", targetLanguage: "ja" })).toMatchObject({
      enabled: true,
      planEnabled: true,
      provider: "apple",
      targetLanguage: "ja",
    });
    // Explicitly persisted Apple choice after upgrade is respected even when both switches are off.
    expect(readTranslation({ enabled: false, planEnabled: false, provider: "apple", targetLanguage: "auto" })).toMatchObject({
      enabled: false,
      planEnabled: false,
      provider: "apple",
    });
    // Manual plan translation works on click with Google without blocking on thinking's auto-send approval.
    expect(translationTarget(defaultTranslation)).toBeNull();
    expect(planTranslationTarget(defaultTranslation)).toEqual({ provider: "google", targetLanguage: "zh-CN" });
    expect(planTranslationTarget({ ...defaultTranslation, enabled: true, planEnabled: false })).toBeNull();
  });
});

describe("literal protection", () => {
  it("withholds code, paths and links, restoring placeholders tolerantly", () => {
    const text = "Check `getUser()` in src/auth.ts and https://example.com/doc.";
    const part = prepare(text)!;
    expect(part.masked).toBe("Check __H0__ in __H1__ and __H2__.");
    expect(part.restore(part.masked)).toBe(text);
    // Tolerates whitespace, casing, single underscore, and fullwidth drift from MT engines.
    expect(part.restore("检查 __ H0 __ 在 _h1_ 和 ＿＿Ｈ２＿＿。")).toBe(
      "检查 `getUser()` 在 src/auth.ts 和 https://example.com/doc。",
    );
    expect(() => part.restore("Missing values")).toThrow();
    expect(() => part.restore(part.masked + "__H0__")).toThrow();
    expect(prepare("callAPI()")).toBeNull();
    expect(prepare("$ pnpm test")).toBeNull();
  });

  it("keeps markdown emphasis and short acronyms readable instead of over-masking", () => {
    const text = "**Checking UI state** for API response with HTTP_PROXY.";
    const part = prepare(text)!;
    expect(part.masked).toBe("**Checking UI state** for API response with __H0__.");
    expect(part.restore("**检查 UI 状态** 获取 API 响应，使用 __H0__。")).toBe(
      "**检查 UI 状态** 获取 API 响应，使用 HTTP_PROXY。",
    );
  });

  it("keeps streaming code intact and never submits fenced blocks", () => {
    const fence = "```ts\nlet value = 1;\n\n// another line.\n```";
    expect(splitSegments(fence.slice(0, -2), false, true)).toEqual([]);
    expect(splitSegments(fence, false, true)).toEqual([fence]);
    expect(prepare(fence)).toBeNull();
    expect(splitSegments("Check `a. b` now. Next", false, false)).toEqual(["Check `a. b` now."]);
    const long = "🧩".repeat(500) + " test.";
    const parts = splitSegments(long, false, true);
    expect(parts.join("")).toBe(long);
    expect(parts.every(p => p.length <= 500)).toBe(true);
  });

  it("removes stray ASCII spaces between translated CJK sentences", () => {
    expect(joinSegments(["第一句。", " 第二句。"], "zh-CN")).toBe("第一句。第二句。");
    expect(joinSegments(["First.", " Second."], "en")).toBe("First. Second.");
  });
});

describe("incremental translation", () => {
  it("translates only new segments while streaming and reuses a completed block on reopen", async () => {
    vi.useFakeTimers();
    translate.mockImplementation(async ({ text }) => "译" + text);
    const show = vi.fn();
    const stream = new TranslationStream(bing, show);
    stream.update("First. Second", false);
    await vi.advanceTimersByTimeAsync(100);
    expect(show.mock.lastCall?.[0].text).toBe("译First. Second");
    stream.update("First. Second sentence", false);
    await vi.advanceTimersByTimeAsync(500);
    expect(translate.mock.calls.map(([r]) => r.text)).toEqual(["First.", "Second sentence"]);
    stream.update("First. Second sentence", true);
    expect(peekCachedTranslation(bing, "First. Second sentence")).toBe("译First. 译Second sentence");
    const reopened = new TranslationStream(bing, show);
    reopened.update("First. Second sentence", true);
    expect(show.mock.lastCall?.[0].text).toBe("译First. 译Second sentence");
    expect(translate).toHaveBeenCalledTimes(2);
    new TranslationStream({ ...bing, targetLanguage: "ja" }, show).update("First.", true);
    expect(translate).toHaveBeenCalledTimes(3);
  });

  it("translates completed blocks by paragraph in a single request instead of per-sentence bursts", async () => {
    translate.mockImplementation(async ({ text }) => `中文(${text})`);
    const show = vi.fn();
    const paragraph = "First sentence here. Second sentence here. Third sentence here.";
    const stream = new TranslationStream(google, show);
    stream.update(paragraph, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0][0].text).toBe(paragraph);
    expect(show.mock.lastCall?.[0].text).toBe(`中文(${paragraph})`);
  });

  it("preserves already translated paragraphs on partial failure instead of wiping the whole block", async () => {
    translate
      .mockResolvedValueOnce("第一段译文。")
      .mockRejectedValueOnce({ code: "translation_rate_limited", message: "翻译服务请求过于频繁，请稍后重试" });
    const show = vi.fn();
    const stream = new TranslationStream(google, show);
    stream.update("Paragraph one.\nParagraph two.", true);
    await vi.waitFor(() => {
      expect(show.mock.lastCall?.[0].error).toBe("翻译服务请求过于频繁，请稍后重试");
    });
    expect(show.mock.lastCall?.[0].text).toBe("第一段译文。\nParagraph two.");
    expect(show.mock.lastCall?.[0].partialError).toBe(true);
    expect(show.mock.lastCall?.[0].translated).toBe(true);
  });

  it("falls back to plain text when a translation engine drops non-code placeholders", async () => {
    translate
      .mockResolvedValueOnce("丢失了占位符")
      .mockResolvedValueOnce("检查 auth.ts 中的配置。");
    const show = vi.fn();
    const stream = new TranslationStream(google, show);
    stream.update("Check config in auth.ts.", true);
    await vi.waitFor(() => {
      expect(show.mock.lastCall?.[0].text).toBe("检查 auth.ts 中的配置。");
    });
    expect(show.mock.lastCall?.[0].error).toBeUndefined();
  });

  it("stops flooding Apple translation while language packs download and auto-resumes when ready", async () => {
    vi.useFakeTimers();
    let ready = false;
    translate.mockImplementation(async ({ text, probeOnly }) => {
      if (!ready) {
        throw { code: "translation_downloading", message: "Apple 翻译语言包正在后台下载" };
      }
      if (probeOnly) return "";
      return "苹果译:" + text;
    });

    const showA = vi.fn();
    const showB = vi.fn();
    const streamA = new TranslationStream(apple, showA);
    const streamB = new TranslationStream(apple, showB);

    streamA.update("First thought block.", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(showA.mock.lastCall?.[0].downloading).toBe(true);

    // Second block starts while download is active: should NOT send another request!
    const callsBeforeB = translate.mock.calls.length;
    streamB.update("Second thought block.", true);
    expect(translate.mock.calls.length).toBe(callsBeforeB);
    expect(showB.mock.lastCall?.[0].downloading).toBe(true);

    // Background probe fires while still downloading -> stays quiet without prompting.
    await vi.advanceTimersByTimeAsync(3000);
    expect(translate.mock.lastCall?.[0].probeOnly).toBe(true);
    expect(showA.mock.lastCall?.[0].downloading).toBe(true);

    // Language pack finishes downloading in the background -> both blocks auto-translate!
    ready = true;
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(0);
    expect(showA.mock.lastCall?.[0].text).toBe("苹果译:First thought block.");
    expect(showB.mock.lastCall?.[0].text).toBe("苹果译:Second thought block.");
    expect(showA.mock.lastCall?.[0].downloading).toBeUndefined();
    streamA.cancel();
    streamB.cancel();
  });

  it("cancels active work and drops queued paragraphs without publishing stale results", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    translate.mockImplementation(async () => "late");
    const stream = new TranslationStream({ ...bing, provider: "custom" }, show);
    stream.update("One. Two.\nThree.\nFour.", true);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0][0].text).toBe("One. Two.");
    stream.cancel();
    await vi.runAllTimersAsync();
    expect(bridge.cancelTranslation).toHaveBeenCalledWith(translate.mock.calls[0][0].requestId);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("discards superseded text and returns the original on translation failure", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    translate.mockResolvedValueOnce("obsolete").mockRejectedValueOnce({ code: "translation_timeout", message: "翻译请求超时" });
    const stream = new TranslationStream(bing, show);
    stream.update("Old.", false);
    stream.update("Corrected.", true);
    await vi.runAllTimersAsync();
    expect(show.mock.lastCall?.[0]).toEqual({
      source: "Corrected.",
      text: "Corrected.",
      translating: false,
      translated: false,
      partialError: false,
      downloading: undefined,
      error: "翻译请求超时",
    });
  });

  it("prioritizes higher-priority visible blocks over older queued requests when slots open", async () => {
    const pending = new Map<string, (value: string) => void>();
    const started: string[] = [];
    translate.mockImplementation(({ text }) => {
      started.push(text);
      return new Promise<string>(resolve => {
        pending.set(text, resolve);
      });
    });

    const custom: TranslationTarget = { ...bing, provider: "custom" };
    const show = vi.fn();
    const sFirst = new TranslationStream(custom, show, { priority: 1 });
    const sOldQueued = new TranslationStream(custom, show, { priority: 1 });
    const sVisible = new TranslationStream(custom, show, { priority: 2 });

    sFirst.update("First block.", true);
    sOldQueued.update("Old queued block.", true);
    sVisible.update("Now visible block.", true);

    expect(started).toEqual(["First block."]);

    pending.get("First block.")!("第一块");
    await vi.waitFor(() => {
      expect(started).toEqual(["First block.", "Now visible block."]);
    });

    pending.get("Now visible block.")!("当前可见块");
    await vi.waitFor(() => {
      expect(started).toEqual(["First block.", "Now visible block.", "Old queued block."]);
    });

    pending.get("Old queued block.")!("旧排队块");
    await Promise.resolve();
  });

  it("suspends unstarted queued blocks on scroll-away without aborting in-flight work or losing completed segments", async () => {
    const pending = new Map<string, (value: string) => void>();
    const started: string[] = [];
    translate.mockImplementation(({ text }) => {
      started.push(text);
      return new Promise<string>(resolve => {
        pending.set(text, resolve);
      });
    });

    const custom: TranslationTarget = { ...bing, provider: "custom" };
    const showA = vi.fn();
    const showB = vi.fn();
    const showC = vi.fn();

    const sA = new TranslationStream(custom, showA, { priority: 1 });
    const sB = new TranslationStream(custom, showB, { priority: 1 });
    sA.update("Block A paragraph one.\nBlock A paragraph two.", true);
    sB.update("Block B offscreen.", true);
    expect(started).toEqual(["Block A paragraph one."]);

    // User scrolls away: suspend A (in-flight p1 + queued p2) and B (queued).
    sA.setSchedule({ suspended: true });
    sB.setSchedule({ suspended: true });
    expect(bridge.cancelTranslation).not.toHaveBeenCalled();

    // New visible block C arrives with higher priority.
    const sC = new TranslationStream(custom, showC, { priority: 2 });
    sC.update("Block C visible.", true);

    pending.get("Block A paragraph one.")!("甲段一。");
    await vi.waitFor(() => {
      expect(started).toEqual(["Block A paragraph one.", "Block C visible."]);
    });
    // Completed p1 of A is preserved even while A is suspended.
    expect(showA.mock.lastCall?.[0].text).toBe("甲段一。\nBlock A paragraph two.");
    expect(showA.mock.lastCall?.[0].translated).toBe(true);
    expect(showA.mock.lastCall?.[0].translating).toBe(false);

    // Finish C -> suspended A.p2 and B remain paused and do not waste requests.
    pending.get("Block C visible.")!("丙块。");
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["Block A paragraph one.", "Block C visible."]);

    // Scroll back to A -> only p2 resumes, p1 is never re-sent.
    sA.setSchedule({ priority: 3, suspended: false });
    await vi.waitFor(() => {
      expect(started).toEqual(["Block A paragraph one.", "Block C visible.", "Block A paragraph two."]);
    });
    pending.get("Block A paragraph two.")!("甲段二。");
    await vi.waitFor(() => {
      expect(showA.mock.lastCall?.[0].text).toBe("甲段一。\n甲段二。");
    });
  });

  it("upgrades a suspended deduped flight when a visible waiter joins the same text", async () => {
    const pending = new Map<string, (value: string) => void>();
    const started: string[] = [];
    translate.mockImplementation(({ text }) => {
      started.push(text);
      return new Promise<string>(resolve => {
        pending.set(text, resolve);
      });
    });

    const custom: TranslationTarget = { ...bing, provider: "custom" };
    const showBlocker = vi.fn();
    const showHidden = vi.fn();
    const showVisible = vi.fn();

    const sBlocker = new TranslationStream(custom, showBlocker, { priority: 1 });
    const sHidden = new TranslationStream(custom, showHidden, { priority: 1 });
    sBlocker.update("Blocker.", true);
    sHidden.update("Shared text.", true);
    sHidden.setSchedule({ suspended: true });

    const sVisible = new TranslationStream(custom, showVisible, { priority: 2 });
    sVisible.update("Shared text.", true);

    pending.get("Blocker.")!("阻塞");
    await vi.waitFor(() => {
      expect(started).toEqual(["Blocker.", "Shared text."]);
    });
    pending.get("Shared text.")!("共享译文");
    await vi.waitFor(() => {
      expect(showVisible.mock.lastCall?.[0].text).toBe("共享译文");
      expect(showHidden.mock.lastCall?.[0].text).toBe("共享译文");
    });
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it("does not enqueue streaming idle timers while suspended and catches up on resume", async () => {
    vi.useFakeTimers();
    translate.mockImplementation(async ({ text }) => "译:" + text);
    const show = vi.fn();
    const stream = new TranslationStream(bing, show, { priority: 1, suspended: true });

    stream.update("Draft thought", false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(translate).not.toHaveBeenCalled();

    stream.update("Draft thought complete.", true);
    expect(translate).not.toHaveBeenCalled();

    stream.setSchedule({ priority: 2, suspended: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(show.mock.lastCall?.[0].text).toBe("译:Draft thought complete.");
  });

  it("defers Apple download auto-resume for suspended streams until visible again", async () => {
    vi.useFakeTimers();
    let ready = false;
    translate.mockImplementation(async ({ text, probeOnly }) => {
      if (!ready) throw { code: "translation_downloading", message: "Apple 翻译语言包正在后台下载" };
      if (probeOnly) return "";
      return "苹果译:" + text;
    });

    const showA = vi.fn();
    const sA = new TranslationStream(apple, showA, { priority: 1 });
    sA.update("Deferred block.", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(showA.mock.lastCall?.[0].downloading).toBe(true);

    sA.setSchedule({ suspended: true });
    const callsWhileSuspended = translate.mock.calls.length;
    ready = true;
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(0);
    // Only the probe request fires; the actual translation waits until the block is visible again.
    expect(translate.mock.calls.slice(callsWhileSuspended).every(([r]) => r.probeOnly)).toBe(true);
    const countBeforeResume = translate.mock.calls.length;
    sA.setSchedule({ priority: 2, suspended: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(translate.mock.calls.length).toBe(countBeforeResume + 1);
    expect(translate.mock.lastCall?.[0].probeOnly).toBeUndefined();
    expect(showA.mock.lastCall?.[0].text).toBe("苹果译:Deferred block.");
    sA.cancel();
  });

  it("preserves whole-block cache hit across suspend, resume, and reopen without polluting cache or re-requesting", async () => {
    translate.mockImplementation(async ({ text }) => "译:" + text);
    const text = "Cached thought block.";
    const showA = vi.fn();
    const a = new TranslationStream(bing, showA);
    a.update(text, true);
    await vi.waitFor(() => {
      expect(peekCachedTranslation(bing, text)).toBe("译:" + text);
    });
    expect(translate).toHaveBeenCalledTimes(1);

    const showB = vi.fn();
    const b = new TranslationStream(bing, showB);
    b.update(text, true);
    expect(showB.mock.lastCall?.[0].text).toBe("译:" + text);
    expect(translate).toHaveBeenCalledTimes(1);

    // Suspending after cache hit must not overwrite cache or published text with original.
    b.setSchedule({ suspended: true });
    expect(peekCachedTranslation(bing, text)).toBe("译:" + text);
    expect(showB.mock.lastCall?.[0].text).toBe("译:" + text);
    expect(showB.mock.lastCall?.[0].translated).toBe(true);

    // Resuming and reopening reuse cached translation without sending another request.
    b.setSchedule({ priority: 2, suspended: false });
    expect(showB.mock.lastCall?.[0].text).toBe("译:" + text);
    expect(translate).toHaveBeenCalledTimes(1);

    const showC = vi.fn();
    const c = new TranslationStream(bing, showC);
    c.update(text, true);
    expect(showC.mock.lastCall?.[0].text).toBe("译:" + text);
    expect(translate).toHaveBeenCalledTimes(1);
  });

  it("never caches an untranslated tail as a complete translation when done arrives while suspended", async () => {
    const pending = new Map<string, (value: string) => void>();
    translate.mockImplementation(({ text }) => new Promise<string>(resolve => {
      pending.set(text, resolve);
    }));

    const show = vi.fn();
    const stream = new TranslationStream(bing, show, { priority: 1 });
    stream.update("First sentence. ", false);
    expect(translate).toHaveBeenCalledTimes(1);

    // Pause and receive completed text with a new untranslated tail.
    stream.setSchedule({ suspended: true });
    const fullText = "First sentence. Second sentence.";
    stream.update(fullText, true);

    // Old in-flight request completes while tail is still unconsumed.
    pending.get("First sentence.")!("第一句。");
    await vi.waitFor(() => {
      expect(show.mock.lastCall?.[0].text).toBe("第一句。 Second sentence.");
    });
    // Full block must NOT be cached yet because the tail is untranslated.
    expect(peekCachedTranslation(bing, fullText)).toBeUndefined();

    // Resuming translates only the remaining tail, then caches the full translation.
    stream.setSchedule({ priority: 2, suspended: false });
    expect(translate).toHaveBeenCalledTimes(2);
    expect(translate.mock.lastCall?.[0].text).toBe("Second sentence.");
    pending.get("Second sentence.")!("第二句。");
    await vi.waitFor(() => {
      expect(peekCachedTranslation(bing, fullText)).toBe("第一句。第二句。");
    });
    expect(show.mock.lastCall?.[0].text).toBe("第一句。第二句。");
  });

  it("reuses block cache populated while a stream was suspended without sending a duplicate request", async () => {
    translate.mockImplementation(async ({ text }) => "译:" + text);
    const text = "Shared while suspended.";
    const showSuspended = vi.fn();
    const suspended = new TranslationStream(bing, showSuspended, { priority: 1, suspended: true });
    suspended.update(text, true);
    expect(translate).not.toHaveBeenCalled();

    const other = new TranslationStream(bing, vi.fn(), { priority: 2 });
    other.update(text, true);
    await vi.waitFor(() => {
      expect(peekCachedTranslation(bing, text)).toBe("译:" + text);
    });
    expect(translate).toHaveBeenCalledTimes(1);

    suspended.setSchedule({ priority: 3, suspended: false });
    expect(showSuspended.mock.lastCall?.[0].text).toBe("译:" + text);
    expect(translate).toHaveBeenCalledTimes(1);
  });
});

describe("execution plan translation", () => {
  it("skips plans already in target language without sending any requests", async () => {
    const controller = new AbortController();
    const chinesePlan = {
      steps: [
        { title: "运行单元测试和类型检查", status: "completed" as const },
        { title: "更新 `src/ui/TurnPlanCard.tsx` 中的 UI 与 API 样式", status: "in_progress" as const },
        { title: "支持 Helm 与 Claude 的配置", status: "pending" as const },
      ],
      description: "保持所有现有缓存逻辑不变。",
    };
    expect(planNeedsTranslation(chinesePlan, "zh-CN")).toBe(false);
    const result = await translatePlan(chinesePlan, google, controller.signal);
    expect(result.changed).toBe(false);
    expect(translate).not.toHaveBeenCalled();

    const englishPlan = {
      steps: [
        { title: "Add backend Drop stash and tests", status: "completed" as const },
        { title: "Run tests and browser preview verification", status: "in_progress" as const },
      ],
    };
    expect(planNeedsTranslation(englishPlan, "en")).toBe(false);
  });

  it("batches foreign steps (English, Russian, Japanese) into one request and caches per step", async () => {
    translate.mockImplementation(async ({ text }) =>
      text
        .split("\n")
        .map(line => `译(${line})`)
        .join("\n"),
    );
    const plan = {
      steps: [
        { title: "Add backend Drop stash and tests", status: "completed" as const },
        { title: "Добавить тесты и проверку", status: "in_progress" as const },
        { title: "バックエンドのテストを追加する", status: "pending" as const },
      ],
    };
    const result = await translatePlan(plan, google, new AbortController().signal);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(result.changed).toBe(true);
    expect(result.steps["Add backend Drop stash and tests"]).toBe("译(Add backend Drop stash and tests)");
    expect(result.steps["Добавить тесты и проверку"]).toBe("译(Добавить тесты и проверку)");
    expect(result.steps["バックエンドのテストを追加する"]).toBe("译(バックエンドのテストを追加する)");

    // Status updates with identical titles hit cache synchronously with zero new requests.
    const updated = {
      steps: plan.steps.map(step => ({ ...step, status: "completed" as const })),
    };
    const cached = peekCachedPlanTranslation(updated, google);
    expect(cached.complete).toBe(true);
    expect(cached.result.changed).toBe(true);
    await translatePlan(updated, google, new AbortController().signal);
    expect(translate).toHaveBeenCalledTimes(1);
  });

  it("translates only non-Chinese segments in mixed Chinese + English/Russian/Japanese steps", async () => {
    const dict: Record<string, string> = {
      "backend Drop stash": "后端删除暂存",
      "tests": "测试",
      "ошибка сети": "网络错误",
      "テスト": "测试",
      "ファイルを確認する": "确认文件",
    };
    translate.mockImplementation(async ({ text }) =>
      text
        .split("\n")
        .map(line => dict[line] ?? line)
        .join("\n"),
    );
    const plan = {
      steps: [
        { title: "添加 backend Drop stash 和 tests", status: "completed" as const },
        { title: "修复 ошибка сети 的超时问题", status: "in_progress" as const },
        { title: "修复 テスト 失败的问题", status: "pending" as const },
        { title: "步骤一：ファイルを確認する", status: "pending" as const },
        { title: "纯中文步骤无需翻译", status: "pending" as const },
      ],
    };
    expect(analyzeTextForTarget("纯中文步骤无需翻译", "zh-CN").mode).toBe("skip");
    expect(analyzeTextForTarget("添加 backend Drop stash 和 tests", "zh-CN").mode).toBe("mixed");
    expect(analyzeTextForTarget("修复 ошибка сети 的超时问题", "zh-CN").mode).toBe("mixed");
    expect(analyzeTextForTarget("修复 テスト 失败的问题", "zh-CN").mode).toBe("mixed");

    const result = await translatePlan(plan, google, new AbortController().signal);
    expect(translate).toHaveBeenCalledTimes(1);
    // Pure Chinese step is never sent to the backend.
    expect(translate.mock.calls[0][0].text).not.toContain("纯中文步骤无需翻译");
    expect(result.steps["添加 backend Drop stash 和 tests"]).toBe("添加后端删除暂存和测试");
    expect(result.steps["修复 ошибка сети 的超时问题"]).toBe("修复网络错误的超时问题");
    expect(result.steps["修复 テスト 失败的问题"]).toBe("修复测试失败的问题");
    expect(result.steps["步骤一：ファイルを確認する"]).toBe("步骤一：确认文件");
    expect(result.steps["纯中文步骤无需翻译"]).toBe("纯中文步骤无需翻译");
  });

  it("falls back to per-item translation if batch line counts drift and preserves code blocks in descriptions", async () => {
    let calls = 0;
    translate.mockImplementation(async ({ text }) => {
      calls++;
      if (calls === 1 && text.includes("\n")) return "single merged line";
      return `中文:${text}`;
    });
    const plan = {
      steps: [
        { title: "Update bridge and `mock.ts`", status: "completed" as const },
        { title: "Add right-click menu", status: "pending" as const },
      ],
      description: "## Scope\n1. Verify build.\n\n```ts\nconst x = 1;\n```",
    };
    const result = await translatePlan(plan, google, new AbortController().signal);
    expect(result.steps["Update bridge and `mock.ts`"]).toBe("中文:Update bridge and `mock.ts`");
    expect(result.steps["Add right-click menu"]).toBe("中文:Add right-click menu");
    expect(result.description).toContain("## 中文:Scope\n");
    expect(result.description).toContain("1. 中文:Verify build.");
    expect(result.description).toContain("```ts\nconst x = 1;\n```");
  });
});
