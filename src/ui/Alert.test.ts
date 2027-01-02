import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Alert } from "./Alert";
import { SettingSelect } from "./SettingSelect";

describe("Alert", () => {
  it("renders Direction E card variant with concentric rings and ripple pulse for warn/danger only", () => {
    const warnHtml = renderToStaticMarkup(
      createElement(
        Alert,
        {
          variant: "card",
          tone: "warn",
          title: "脚本需确认",
          meta: "/path/to/automation.json",
          actions: createElement("button", { type: "button", className: "helm-alert-btn" }, "信任"),
        },
        "运行前请检查命令",
      ),
    );
    expect(warnHtml).toContain("helm-alert--card");
    expect(warnHtml).toContain("helm-alert-badge");
    expect(warnHtml).toContain("helm-alert-ring--outer");
    expect(warnHtml).toContain("helm-alert-ring--inner");
    expect(warnHtml).toContain("helm-alert-ring--pulse");
    expect(warnHtml).toContain("脚本需确认");
    expect(warnHtml).toContain("/path/to/automation.json");
    expect(warnHtml).toContain("信任");

    const infoHtml = renderToStaticMarkup(
      createElement(Alert, { variant: "card", tone: "info", title: "设备登录" }, "请核对验证码"),
    );
    expect(infoHtml).toContain("helm-alert-ring--inner");
    expect(infoHtml).not.toContain("helm-alert-ring--pulse");
  });

  it("renders distinct variants for banner, inline, strip, and accent with dismiss control", () => {
    const bannerHtml = renderToStaticMarkup(
      createElement(Alert, { variant: "banner", tone: "warn", indicator: "dot" }, "Guard 未开启"),
    );
    expect(bannerHtml).toContain("helm-alert--banner");
    expect(bannerHtml).toContain("helm-alert-dot");
    expect(bannerHtml).not.toContain("helm-alert-badge");

    const stripHtml = renderToStaticMarkup(
      createElement(Alert, { variant: "strip", tone: "danger", edge: "top", role: "alert" }, "读取失败"),
    );
    expect(stripHtml).toContain("helm-alert--strip");
    expect(stripHtml).toContain('data-edge="top"');
    expect(stripHtml).toContain('role="alert"');

    const accentHtml = renderToStaticMarkup(
      createElement(
        Alert,
        { variant: "accent", tone: "danger", compact: true, onDismiss: () => {} },
        "提交失败",
      ),
    );
    expect(accentHtml).toContain("helm-alert--accent");
    expect(accentHtml).toContain("is-compact");
    expect(accentHtml).toContain("helm-alert-dismiss");
  });
});

describe("SettingSelect field sizing", () => {
  it("supports fullWidth and md drawer-field height for aligned modal forms while keeping default compact width", () => {
    const defaultHtml = renderToStaticMarkup(
      createElement(SettingSelect, {
        ariaLabel: "默认选择",
        value: "a",
        options: [{ value: "a", label: "选项 A" }],
        onChange: () => {},
      }),
    );
    expect(defaultHtml).toContain("w-[220px]");
    expect(defaultHtml).toContain("h-8");

    const fieldHtml = renderToStaticMarkup(
      createElement(SettingSelect, {
        ariaLabel: "主机权限上限",
        fullWidth: true,
        size: "md",
        align: "start",
        value: "acceptEdits",
        options: [{ value: "acceptEdits", label: "允许编辑任务副本" }],
        onChange: () => {},
      }),
    );
    expect(fieldHtml).toContain("drawer-field");
    expect(fieldHtml).toContain("h-9");
    expect(fieldHtml).toContain("w-full");
    expect(fieldHtml).not.toContain("w-[220px]");
  });
});
