import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SubagentRecord } from "../chat/subagents";
import { SwarmMemberAvatars } from "./SwarmPanel";

function makeMember(id: string, status: SubagentRecord["status"] = "running"): SubagentRecord {
  return {
    id,
    name: id,
    status,
    inspectable: true,
    events: [],
  };
}

describe("SwarmMemberAvatars", () => {
  it("renders up to 4 member avatars cleanly spaced without overlapping square rings", () => {
    const members = [
      makeMember("agent-1", "running"),
      makeMember("agent-2", "running"),
      makeMember("agent-3", "running"),
      makeMember("agent-4", "waiting"),
      makeMember("agent-5", "completed"),
    ];

    const html = renderToStaticMarkup(createElement(SwarmMemberAvatars, { members }));
    const svgs = html.match(/<svg\b[^>]*>/g) ?? [];

    expect(svgs).toHaveLength(4);
    expect(html).toContain('title="5 位成员"');
    expect(html).toContain("gap-0.5");
    expect(html).not.toContain("-ml-1.5");
    expect(html).not.toContain("ring-2");
    expect(html).not.toContain("ring-surface");
  });

  it("renders nothing when there are no members", () => {
    const html = renderToStaticMarkup(createElement(SwarmMemberAvatars, { members: [] }));
    expect(html).toBe("");
  });
});
