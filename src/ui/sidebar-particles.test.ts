import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BUILTINS } from "../harness";
import { harnessPaths } from "./Icons";
import { SidebarStatus } from "./SidebarStatus";
import { makeCloud, paintParticles, particlePhase, SUCCESS_MS } from "./sidebar-particles";
import { avatarImage, firstCharacter, PROJECT_AVATAR_TONES, projectAvatarTone, projectInitial } from "./project-avatar";
import { ProjectBadge } from "./ProjectBadge";

describe("sidebar particles", () => {
  it("rotates between short holds of the runtime symbol, with the same shape at the loop boundary", () => {
    expect(particlePhase("running", 0, false).mark).toBe(1);
    expect(particlePhase("running", 1800, false).mark).toBe(0);
    expect(particlePhase("running", 7600, false).mark).toBe(0);
    expect(particlePhase("running", 7900, false).mark).toBeGreaterThan(0);
    expect(particlePhase("running", 8200, false).mark).toBe(1);
  });

  it("uses distinct runtime outlines and a bounded, evenly distributed monochrome cloud", () => {
    const outlines = BUILTINS.map(({ id }) => harnessPaths[id]);
    expect(new Set([...outlines, harnessPaths.plugin]).size).toBe(BUILTINS.length + 1);
    const points = Array.from({ length: 225 }, (_, i) => ({ x: i % 15 - 7, y: Math.floor(i / 15) - 7 }));
    const cloud = makeCloud(points);
    expect(cloud).toHaveLength(48);
    expect(new Set(cloud.map(p => p.mark)).size).toBe(48);
    for (const time of [0, 920, 2700]) {
      const arc = vi.fn();
      const ctx = { clearRect() {}, beginPath() {}, arc, fill() {} } as unknown as CanvasRenderingContext2D;
      paintParticles(ctx, cloud, "running", time, time, false);
      expect(ctx.fillStyle).toBe("#000");
      expect(arc).toHaveBeenCalledTimes(48);
      for (const [x, y, radius] of arc.mock.calls) {
        expect(radius).toBeGreaterThan(0.35);
        expect(radius).toBeLessThan(0.6);
        expect(Math.max(Math.abs(x), Math.abs(y)) + radius).toBeLessThanOrEqual(8);
      }
    }
  });

  it("settles into a check and fades for a seen reply", () => {
    expect(particlePhase("success", 0, false, 3000).check).toBe(0);
    expect(particlePhase("success", 580, false)).toMatchObject({ check: 1, opacity: 1 });
    expect(particlePhase("success", SUCCESS_MS, false).opacity).toBe(0);
  });

  it("supports reduced motion, renders unread and error as status dots, and keeps approvals ahead of success", () => {
    expect(particlePhase("running", 3000, true).mark).toBe(1);
    expect(particlePhase("success", 1, true).check).toBe(1);
    const render = (status: "pending" | "error" | "running" | "live" | "unread", finishedAt = Date.now()) =>
      renderToStaticMarkup(createElement(SidebarStatus, { entry: { status, harness: "codex", finishedAt } }, "12:30"));
    expect(render("pending")).toContain("等待确认");
    const errorHtml = render("error");
    expect(errorHtml).toContain("出错");
    expect(errorHtml).toContain("sidebar-state");
    expect(errorHtml).toContain("sidebar-status-dot");
    expect(errorHtml).toContain('data-tone="error"');
    expect(render("running")).toContain("sidebar-particles");
    expect(render("live")).toContain("已完成");
    expect(render("live")).toContain("sidebar-particles");
    expect(render("live", 1)).toBe("12:30");
    const unreadHtml = render("unread", 1);
    expect(unreadHtml).toContain("有新回复");
    expect(unreadHtml).toContain("sidebar-state");
    expect(unreadHtml).toContain("sidebar-status-dot");
    expect(unreadHtml).toContain('data-tone="unread"');
    expect(unreadHtml).not.toContain("sidebar-particles");
  });
});

describe("project avatars", () => {
  it("preserves Chinese, emoji sequences and custom letter case", () => {
    expect(projectInitial(" atlas")).toBe("A");
    expect(projectInitial("工作台")).toBe("工");
    expect(projectInitial("👩🏽‍💻 studio")).toBe("👩🏽‍💻");
    expect(firstCharacter("demo")).toBe("d");
    expect(projectInitial("   ")).toBe("?");
  });

  it("rejects unsupported or oversized files before decoding", async () => {
    await expect(avatarImage({ type: "image/svg+xml", size: 100 } as File)).rejects.toThrow();
    await expect(avatarImage({ type: "image/png", size: 11 * 1024 * 1024 } as File)).rejects.toThrow();
  });

  it("maps project paths to deterministic avatar tones and renders workspace badges with worktree names", () => {
    const tone = projectAvatarTone("/path/to/workspace/atlas");
    expect(PROJECT_AVATAR_TONES).toContain(tone);
    expect(projectAvatarTone("/path/to/workspace/atlas")).toBe(tone);
    const html = renderToStaticMarkup(
      createElement(ProjectBadge, {
        cwd: "/path/to/workspace/atlas",
        name: "atlas",
        spaceName: "feat-ui",
      }),
    );
    expect(html).toContain("task-project-chip");
    expect(html).toContain(">A<");
    expect(html).toContain("atlas");
    expect(html).toContain("feat-ui");
  });
});
