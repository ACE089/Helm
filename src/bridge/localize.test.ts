import { afterEach, describe, expect, it } from "vitest";
import { setLanguagePreference } from "../locale";
import { localizeBackendError, localizeBackendMessage } from "./localize";

afterEach(() => { setLanguagePreference("system"); });

describe("backend messages", () => {
  it("keeps Chinese as written and translates whole messages for the other languages", () => {
    expect(localizeBackendMessage("工作目录不存在", "zh-CN")).toBe("工作目录不存在");
    expect(localizeBackendMessage("工作目录不存在", "en")).toBe("The working directory does not exist");
    expect(localizeBackendMessage("工作目录不存在", "ja")).toBe("作業ディレクトリが存在しません");
    expect(localizeBackendMessage("工作目录不存在", "ko-KR")).toBe("작업 디렉터리가 없습니다");
    expect(localizeBackendMessage("重试中…", "en")).toBe("Retrying…");
    expect(localizeBackendMessage("重试中…", "ja")).toBe("再試行中…");
    expect(localizeBackendMessage("重试中…", "ko-KR")).toBe("재시도 중…");
    expect(localizeBackendMessage("工作目录不存在", "fr")).toBe("工作目录不存在");
  });

  it("follows the interface language when no tag is given", () => {
    // The test host language is pinned to Simplified Chinese.
    expect(localizeBackendMessage("工作目录不存在")).toBe("工作目录不存在");
    setLanguagePreference("ko");
    expect(localizeBackendMessage("工作目录不存在")).toBe("작업 디렉터리가 없습니다");
  });

  it("fills message templates and inserts captured values literally", () => {
    expect(localizeBackendMessage("无法读取插件 manifest.json：$& <b>x</b>", "en"))
      .toBe("Could not read the plugin manifest.json: $& <b>x</b>");
    expect(localizeBackendMessage("已推送并关联 origin/feat/x", "en")).toBe("Pushed and set upstream to origin/feat/x");
    expect(localizeBackendMessage("已恢复 3 个文件，移除 2 个", "en")).toBe("Restored 3 files, removed 2");
    expect(localizeBackendMessage("已恢复 3 个文件，移除 2 个，跳过 1 个", "en"))
      .toBe("Restored 3 files, removed 2, skipped 1");
    expect(localizeBackendMessage("已将 main 合入 feature", "ja")).toBe("main を feature にマージしました");
  });

  it("never rewrites text it does not recognize completely", () => {
    for (const text of [
      "fatal: not a git repository",
      "unexpected 工作目录不存在",
      "工作目录不存在，请检查后重试",
      "关于工作目录不存在：{cwd}",
      "",
    ]) {
      expect(localizeBackendMessage(text, "en")).toBe(text);
    }
    // A known template still translates while its captured part stays verbatim.
    expect(localizeBackendMessage("工作目录不存在：/path/to/workspace", "en"))
      .toBe("The working directory does not exist: /path/to/workspace");
  });

  it("translates the Guard reason nested inside a launch block", () => {
    expect(localizeBackendMessage("守卫闸门未开放（ClaudeGuard 已手动暂停外网），已阻止启动。", "en"))
      .toBe("The Guard gate is closed (ClaudeGuard has paused outbound traffic). Launch was blocked.");
    // An unknown reason is passed through inside a translated wrapper.
    expect(localizeBackendMessage("Guard 闸门关闭，消息不会发出 · custom reason", "en"))
      .toBe("The Guard gate is closed. The message will not be sent · custom reason");
    expect(
      localizeBackendMessage(
        "取出未完成，已保留储藏。请检查工作区：目标文件的暂存版本已变化，请先处理当前暂存的更改",
        "en",
      ),
    ).toBe(
      "Restore incomplete. The stash was kept. Check the working tree: The staged version of a target file changed. Resolve staged changes first.",
    );
  });

  it("translates the gate reasons and launch errors ClaudeGuard returns", () => {
    expect(localizeBackendMessage("独立链式出口与安全租约已验证", "ja")).toBe("独立チェーン出口と安全リースを検証済み");
    expect(localizeBackendMessage("出口安全租约已到期，等待复检续期", "ko")).toBe("출구 안전 리스가 만료되어 재검증 및 갱신 대기 중입니다");
    expect(localizeBackendMessage("Clash Verge 链式异常（链式=relay，中转=-）", "en"))
      .toBe("Clash Verge chain unhealthy (chain=relay, relay=-)");
    expect(localizeBackendMessage('直连域名 "example.com" 不是合法的主机名或 IPv4 地址', "en"))
      .toBe('Direct domain "example.com" is not a valid hostname or IPv4 address');
    expect(localizeBackendMessage("守卫闸门未开放（Clash Verge 未运行），已阻止启动 Claude Code 以防泄露。", "ko"))
      .toBe("가드 게이트가 닫혀 있어(Clash Verge가 실행 중이 아닙니다) 유출 방지를 위해 Claude Code 실행을 차단했습니다.");
  });
});

describe("backend errors", () => {
  it("translates plain strings and keeps the shape of error objects", () => {
    expect(localizeBackendError("工作目录不存在", "en")).toBe("The working directory does not exist");
    const error = { code: "io", message: "工作目录不存在" };
    expect(localizeBackendError(error, "en")).toEqual({ code: "io", message: "The working directory does not exist" });
    expect(error.message).toBe("工作目录不存在");
  });

  it("returns anything else as the same value", () => {
    const instance = new Error("工作目录不存在");
    const plain = { code: "git", message: "fatal: not a git repository" };
    const shaped = { message: "工作目录不存在" };
    for (const value of [instance, plain, shaped, null, undefined, 42, "fatal: not a git repository"]) {
      expect(localizeBackendError(value, "en")).toBe(value);
    }
  });
});

describe("backend catalogs", () => {
  const catalogs = import.meta.glob<Record<string, string[]>>("../i18n/backend*.json", {
    eager: true, import: "default",
  });
  const fields = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

  it("are complete and keep placeholders aligned", () => {
    const sources = new Set<string>();
    for (const catalog of Object.values(catalogs)) {
      for (const [source, translations] of Object.entries(catalog)) {
        expect(sources.has(source), source).toBe(false);
        sources.add(source);
        expect(translations, source).toHaveLength(3);
        for (const text of translations) expect(fields(text), source).toEqual(fields(source));
      }
    }
    expect(sources.size).toBeGreaterThan(500);
  });

  it("separate every placeholder with literal text so messages can be matched", () => {
    for (const catalog of Object.values(catalogs)) {
      for (const source of Object.keys(catalog)) {
        const parts = source.split(/\{[^{}]*\}/);
        if (parts.length > 1) expect(parts.slice(1, -1).every(Boolean), source).toBe(true);
      }
    }
  });
});
