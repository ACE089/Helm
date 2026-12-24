import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useAppProxy = new Proxy(actual.useApp, {
    apply(target, thisArg, args) {
      const selector = args[0] as ((state: ReturnType<typeof actual.useApp.getState>) => unknown) | undefined;
      if (typeof selector === "function") return selector(actual.useApp.getState());
      return target.apply(thisArg, args as never);
    },
  });
  return { ...actual, useApp: useAppProxy };
});

import { useApp } from "../app-store";
import type { HarnessUpdateCheck } from "../bridge";
import type { BuiltinHarnessId, HarnessId } from "../harness";
import {
  HARNESS_UPDATE_ORDER,
  HarnessUpdateCard,
  computePopoverPosition,
  parseChangelogBlocks,
  visibleHarnessUpdates,
} from "./HarnessUpdateCard";

function makeCheck(
  id: HarnessId,
  overrides: Partial<HarnessUpdateCheck> = {},
): HarnessUpdateCheck {
  const names: Partial<Record<BuiltinHarnessId, string>> = {
    claude: "Claude Code",
    codex: "Codex",
    antigravity: "Google Antigravity",
    pi: "Pi",
    opencode: "OpenCode",
    kimi: "Kimi Code",
  };
  return {
    id,
    name: names[id as BuiltinHarnessId] ?? id,
    installed: true,
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    updateAvailable: true,
    canUpdate: true,
    releaseUrl: "https://example.com/releases",
    error: null,
    ...overrides,
  };
}

describe("visibleHarnessUpdates", () => {
  it("uses canonical harness ordering regardless of input object key order", () => {
    const updates: Partial<Record<BuiltinHarnessId, HarnessUpdateCheck>> = {
      opencode: makeCheck("opencode"),
      kimi: makeCheck("kimi"),
      antigravity: makeCheck("antigravity"),
      pi: makeCheck("pi"),
      claude: makeCheck("claude"),
      codex: makeCheck("codex"),
    };

    const visible = visibleHarnessUpdates(updates, {}, {}, new Set());
    expect(visible.map((item) => item.id)).toEqual([...HARNESS_UPDATE_ORDER]);
  });

  it("excludes uninstalled, up-to-date, and missing-latestVersion entries", () => {
    const updates: Partial<Record<BuiltinHarnessId, HarnessUpdateCheck>> = {
      claude: makeCheck("claude", { installed: false, updateAvailable: true }),
      codex: makeCheck("codex", { updateAvailable: false, latestVersion: "1.0.0" }),
      antigravity: makeCheck("antigravity", { latestVersion: null }),
      pi: makeCheck("pi", { updateAvailable: true, latestVersion: "1.2.0" }),
    };

    const visible = visibleHarnessUpdates(updates, {}, {}, new Set());
    expect(visible.map((item) => item.id)).toEqual(["pi"]);
  });

  it("hides dismissed versions and re-shows when a newer latestVersion arrives", () => {
    const updates: Partial<Record<BuiltinHarnessId, HarnessUpdateCheck>> = {
      claude: makeCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348" }),
      codex: makeCheck("codex", { currentVersion: "0.174.0", latestVersion: "0.178.0" }),
    };

    const hidden = visibleHarnessUpdates(
      updates,
      { claude: "2.1.348", codex: "0.177.0" },
      {},
      new Set(),
    );
    expect(hidden.map((item) => item.id)).toEqual(["codex"]);

    const newerVersionUpdates: Partial<Record<BuiltinHarnessId, HarnessUpdateCheck>> = {
      ...updates,
      claude: makeCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.349" }),
    };
    const reshown = visibleHarnessUpdates(
      newerVersionUpdates,
      { claude: "2.1.348", codex: "0.177.0" },
      {},
      new Set(),
    );
    expect(reshown.map((item) => item.id)).toEqual(["claude", "codex"]);
  });

  it("retains currently updating and session-completed rows", () => {
    const updates: Partial<Record<BuiltinHarnessId, HarnessUpdateCheck>> = {
      claude: makeCheck("claude", {
        currentVersion: "2.1.348",
        latestVersion: "2.1.348",
        updateAvailable: false,
      }),
      codex: makeCheck("codex", {
        currentVersion: "0.174.0",
        latestVersion: "0.178.0",
        updateAvailable: true,
      }),
      antigravity: makeCheck("antigravity", {
        currentVersion: "1.5.21",
        latestVersion: "1.5.31",
        updateAvailable: true,
      }),
    };

    const visible = visibleHarnessUpdates(
      updates,
      { codex: "0.178.0" },
      { codex: true },
      new Set<BuiltinHarnessId>(["claude"]),
    );
    expect(visible.map((item) => item.id)).toEqual(["claude", "codex", "antigravity"]);
  });
});

describe("computePopoverPosition", () => {
  it("places popover to the right of the anchor and bottom-aligned when space allows", () => {
    expect(
      computePopoverPosition({ right: 260, bottom: 820 }, 1280, 900),
    ).toEqual({
      left: 270,
      bottom: 80,
    });
  });

  it("clamps left and bottom within 12px viewport padding", () => {
    expect(
      computePopoverPosition({ right: 1100, bottom: 896 }, 1280, 900),
    ).toEqual({
      left: 872,
      bottom: 12,
    });

    expect(
      computePopoverPosition({ right: -40, bottom: 100 }, 1280, 900),
    ).toEqual({
      left: 12,
      bottom: 428,
    });
  });

  it("clamps cleanly when viewport is smaller than default popover dimensions", () => {
    expect(
      computePopoverPosition({ right: 200, bottom: 300 }, 360, 420),
    ).toEqual({
      left: 12,
      bottom: 12,
    });
  });
});

describe("parseChangelogBlocks", () => {
  it("parses headings, nested bullets, code fences, and degenerate lines safely", () => {
    const blocks = parseChangelogBlocks([
      "### v1.5.31",
      "- Added `acp` support",
      "  * Nested **bold** item",
      "-   ",
      "##   ",
      "```sh",
      "echo ok",
      "```",
      "Final note.",
    ].join("\n"));

    expect(blocks).toEqual([
      { kind: "heading", level: 3, text: "v1.5.31" },
      {
        kind: "list",
        items: [
          { indent: false, text: "Added `acp` support" },
          { indent: true, text: "Nested **bold** item" },
        ],
      },
      { kind: "paragraph", text: "- ##" },
      { kind: "code", text: "echo ok" },
      { kind: "paragraph", text: "Final note." },
    ]);
  });
});

describe("HarnessUpdateCard", () => {
  beforeEach(() => {
    useApp.setState({
      harnessUpdates: {},
      harnessUpdating: {},
      harnessUpdateResults: {},
      harnessChangelogs: {},
      dismissedUpdates: {},
      settingsOpen: false,
    });
  });

  it("renders nothing when there are no visible updates", () => {
    const html = renderToStaticMarkup(createElement(HarnessUpdateCard));
    expect(html).toBe("");
  });

  it("renders update summary card when updates are available", () => {
    useApp.setState({
      harnessUpdates: {
        claude: makeCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348" }),
        codex: makeCheck("codex", { currentVersion: "0.174.0", latestVersion: "0.178.0" }),
      },
    });
    const html = renderToStaticMarkup(createElement(HarnessUpdateCard));
    expect(html).toContain("2 个更新");
    expect(html).toContain("Claude Code, Codex");
    expect(html).toContain("全部更新");
  });

  it("renders slow-network timeout prompt and no-timeout download button", () => {
    useApp.setState({
      harnessUpdates: {
        claude: makeCheck("claude", { currentVersion: "2.1.348", latestVersion: "2.1.351" }),
      },
      harnessUpdateResults: {
        claude: {
          id: "claude",
          success: false,
          previousVersion: "2.1.348",
          newVersion: "2.1.348",
          message: "更新超时（超过 10 分钟），检测到网络连通正常，可能是下载较慢导致，可选择不限超时下载",
          canRetryWithoutTimeout: true,
        },
      },
    });
    const html = renderToStaticMarkup(createElement(HarnessUpdateCard));
    expect(html).toContain("Claude Code 更新失败");
    expect(html).toContain("检测到网络连通正常");
    expect(html).toContain("不限超时下载");
    expect(html).toContain("重试");
  });

  it("includes plugin updates after built-ins and shows 查看更新 for check-only plugins", () => {
    const visible = visibleHarnessUpdates(
      {
        "plugin.zeta": makeCheck("plugin.zeta", { name: "Zeta CLI", canUpdate: false }),
        codex: makeCheck("codex"),
        "plugin.alpha": makeCheck("plugin.alpha", { name: "Alpha CLI", canUpdate: true }),
      },
      {},
      {},
      new Set(),
    );
    expect(visible.map((item) => item.id)).toEqual(["codex", "plugin.alpha", "plugin.zeta"]);

    useApp.setState({
      harnessUpdates: {
        "plugin.checkonly": makeCheck("plugin.checkonly", {
          name: "Custom CLI",
          currentVersion: "1.0.0",
          latestVersion: "2.0.0",
          canUpdate: false,
        }),
      },
    });
    const html = renderToStaticMarkup(createElement(HarnessUpdateCard));
    expect(html).toContain("1 个更新");
    expect(html).toContain("Custom CLI");
    expect(html).toContain("查看更新");
    expect(html).not.toContain("全部更新");
  });
});
