import { afterEach, describe, expect, it, vi } from "vitest";
import { bridge, type ProviderProfile } from "../bridge";
import { defaultTranslation, destination, readTranslation, translationModels, translationTarget, type TranslationTarget } from "./config";
import { prepare, splitSegments } from "./segments";
import { TranslationStream } from "./stream";

vi.mock("../bridge", () => ({
  bridge: { translateThinking: vi.fn(), cancelTranslation: vi.fn(async () => {}) },
}));

const translate = vi.mocked(bridge.translateThinking);
const bing: TranslationTarget = { provider: "bing", targetLanguage: "zh-CN" };

afterEach(() => {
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
  it("withholds code, paths and links, restoring only intact placeholders", () => {
    const text = "Check `getUser()` in src/auth.ts and https://example.com/doc.";
    const part = prepare(text)!;
    expect(part.masked).toBe("Check __H0__ in __H1__ and __H2__.");
    expect(part.restore(part.masked)).toBe(text);
    expect(() => part.restore("Missing values")).toThrow();
    expect(() => part.restore(part.masked + "__H0__")).toThrow();
    expect(prepare("callAPI()")).toBeNull();
    expect(prepare("$ pnpm test")).toBeNull();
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
});

describe("incremental translation", () => {
  it("translates only new segments and reuses a completed block on reopen", async () => {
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
    const reopened = new TranslationStream(bing, show);
    reopened.update("First. Second sentence", true);
    expect(show.mock.lastCall?.[0].text).toBe("译First. 译Second sentence");
    expect(translate).toHaveBeenCalledTimes(2);
    new TranslationStream({ ...bing, targetLanguage: "ja" }, show).update("First.", true);
    expect(translate).toHaveBeenCalledTimes(3);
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
    expect(show.mock.lastCall?.[0]).toEqual({ source: "Corrected.", text: "Corrected.", error: "翻译请求超时" });
  });
});
