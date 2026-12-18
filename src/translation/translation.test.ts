import { afterEach, describe, expect, it, vi } from "vitest";
import { bridge, type ProviderProfile } from "../bridge";
import { defaultTranslation, destination, readTranslation, translationModels, translationTarget, type TranslationTarget } from "./config";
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
    const settings = { enabled: true, provider: "custom", targetLanguage: "ja", profileId: "p1", model: "small" } as const;
    expect(translationModels(profile)).toEqual(["small", "large"]);
    const approved = { ...settings, approvedDestination: destination(settings, profile)! };
    expect(translationTarget(approved, profile)).toEqual({
      provider: "custom", profileHost: profile.host, profileId: "p1", model: "small", targetLanguage: "ja",
    });
    expect(translationTarget(approved)).toBeNull();
    expect(translationTarget(approved, { ...profile, host: "other.example.com" })).toBeNull();
    expect(translationTarget({ ...approved, model: "missing" }, profile)).toBeNull();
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
});
