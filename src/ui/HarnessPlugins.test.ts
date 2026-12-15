import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { PluginInfo } from "../bridge/types";
import { HarnessPlugins } from "./HarnessPlugins";

const plugins: PluginInfo[] = [{
  id: "plugin.demo", name: "Demo", source: "https://example.org/demo.git", root: "/example",
  enabled: true, version: "1.1.0", apiVersion: "2.0.0", status: "incompatible",
  message: "不支持 API 2", runtime: { type: "adapter", command: "node", args: ["./demo.mjs"] },
  capabilities: [], values: { label: "<example>", verbose: true },
  settings: [
    { key: "label", type: "string", label: "欢迎语" },
    { key: "verbose", type: "boolean", label: "详细输出" },
    { key: "theme", type: "select", label: "配色", options: ["dark", "light"] },
  ],
}];

vi.mock("../app-store", () => ({
  useApp: (select: (s: { plugins: PluginInfo[] }) => unknown) => select({ plugins }),
}));

it("shows both import paths, escaped declarative settings and an actionable update alert", () => {
  const html = renderToStaticMarkup(createElement(HarnessPlugins, { onBuiltin: vi.fn() }));
  for (const text of ["选择本地文件夹", "从 Git 导入", "从 Git 更新", "重新检测", "需要更新", "不支持 API 2",
    "node ./demo.mjs", "欢迎语", "&lt;example&gt;", "详细输出", "配色", "保存配置", "内置运行环境"]) {
    expect(html).toContain(text);
  }
  expect(html).toContain('role="alert"');
  expect(html).not.toContain("<example>");
});
