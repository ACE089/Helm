import { describe, expect, it } from "vitest";
import {
  dateInput,
  dueAt,
  isSessionSchedule,
  localTime,
  nextOccurrence,
  schedulePermissionsMatch,
  supportsScheduling,
  timeInput,
  validInput,
  validPlan,
  validRule,
  validTarget,
  type ScheduleInput,
  type ScheduledMessage,
} from "./schedule";

function baseInput(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return {
    title: "Daily summary",
    message: "Summarize commits from the last day.",
    cwd: "/path/to/workspace",
    runtime: {
      harness: "claude",
      mode: "default",
      model: null,
      effort: null,
      acpConfig: {},
    },
    rule: { frequency: "daily", time: "09:00" },
    ...overrides,
  };
}

describe("scheduled permission checks", () => {
  it.each([
    ["codex", "review", "full"],
    ["kimi", "default", "auto"],
    ["antigravity", "default", "bypass"],
    ["antigravity", "plan", "bypass-permissions"],
  ] as const)("requires renewed consent for %s changing from %s to %s", (harness, before, after) => {
    const modeId = harness === "antigravity" ? "approval" : "mode";
    const saved = { ...baseInput().runtime, harness, acpConfig: { [modeId]: before, model: "model-a" } };
    const current = { harness, modeId, mode: "default" as const, permission: after };
    expect(schedulePermissionsMatch(saved, current)).toBe(false);
    expect(schedulePermissionsMatch({ ...saved, acpConfig: {} }, current)).toBe(false);
    expect(schedulePermissionsMatch(saved, { ...current, permission: before })).toBe(true);
    expect(schedulePermissionsMatch({ ...saved, acpConfig: { [modeId]: after } }, current)).toBe(true);
  });

  it("compares the saved Claude mode independently of the model", () => {
    const saved = { ...baseInput().runtime, mode: "plan" as const, model: "model-a" };
    expect(schedulePermissionsMatch(saved, { harness: "claude", mode: "acceptEdits", modeId: "mode" })).toBe(false);
    expect(schedulePermissionsMatch(saved, { harness: "claude", mode: "plan", modeId: "mode" })).toBe(true);
  });
});

describe("schedule rules and nextOccurrence", () => {
  it("formats local dates and rejects impossible calendar dates", () => {
    const sample = new Date(2026, 2, 5, 9, 7, 0);
    expect(dateInput(sample)).toBe("2026-03-05");
    expect(timeInput(sample)).toBe("09:07");
    expect(localTime("2026-03-05", "09:07")).toBe(sample.getTime());
    expect(Number.isNaN(localTime("2026-02-30", "09:00"))).toBe(true);
    expect(Number.isNaN(localTime("2026-13-01", "09:00"))).toBe(true);
  });

  it("computes one-off occurrences strictly after the cursor", () => {
    const target = new Date(2026, 5, 10, 14, 30, 0).getTime();
    expect(nextOccurrence({ frequency: "once", at: target }, target - 1)).toBe(target);
    expect(nextOccurrence({ frequency: "once", at: target }, target)).toBeNull();
    expect(nextOccurrence({ frequency: "once", at: target }, target + 1)).toBeNull();
  });

  it("computes daily occurrences today or tomorrow without re-firing at exact match", () => {
    const rule = { frequency: "daily" as const, time: "09:30" };
    const before = new Date(2026, 4, 10, 9, 29, 59).getTime();
    const exact = new Date(2026, 4, 10, 9, 30, 0).getTime();
    const nextDay = new Date(2026, 4, 11, 9, 30, 0).getTime();

    expect(nextOccurrence(rule, before)).toBe(exact);
    expect(nextOccurrence(rule, exact)).toBe(nextDay);
  });

  it("computes multi-day weekly schedules and wraps cleanly to the next week", () => {
    // 2026-05-11 is Monday (1), 2026-05-13 is Wednesday (3), 2026-05-15 is Friday (5).
    const rule = { frequency: "weekly" as const, weekdays: [1, 3, 5], time: "16:00" };
    const monMorning = new Date(2026, 4, 11, 8, 0).getTime();
    const monAfternoon = new Date(2026, 4, 11, 16, 0).getTime();
    const friEvening = new Date(2026, 4, 15, 16, 0).getTime();

    expect(nextOccurrence(rule, monMorning)).toBe(new Date(2026, 4, 11, 16, 0).getTime());
    expect(nextOccurrence(rule, monAfternoon)).toBe(new Date(2026, 4, 13, 16, 0).getTime());
    expect(nextOccurrence(rule, friEvening)).toBe(new Date(2026, 4, 18, 16, 0).getTime());
  });

  it("clamps monthly 31st schedules to the end of short months and restores 31st next month", () => {
    const rule = { frequency: "monthly" as const, day: 31, time: "10:00" };
    const jan31 = new Date(2026, 0, 31, 10, 0).getTime();
    const feb28 = new Date(2026, 1, 28, 10, 0).getTime();
    const mar31 = new Date(2026, 2, 31, 10, 0).getTime();
    const apr30 = new Date(2026, 3, 30, 10, 0).getTime();
    const may31 = new Date(2026, 4, 31, 10, 0).getTime();

    expect(nextOccurrence(rule, jan31)).toBe(feb28);
    expect(nextOccurrence(rule, feb28)).toBe(mar31);
    expect(nextOccurrence(rule, mar31)).toBe(apr30);
    expect(nextOccurrence(rule, apr30)).toBe(may31);

    // Leap year February 2028 clamps 31st to Feb 29, and Dec 31 rolls cleanly into Jan next year.
    expect(nextOccurrence(rule, new Date(2028, 0, 31, 10, 0).getTime())).toBe(new Date(2028, 1, 29, 10, 0).getTime());
    expect(nextOccurrence(rule, new Date(2026, 11, 31, 10, 0).getTime())).toBe(new Date(2027, 0, 31, 10, 0).getTime());
  });

  it("accepts Antigravity only for auto-send plans explicitly saved for that harness", () => {
    const input = baseInput({ runtime: { ...baseInput().runtime, harness: "antigravity" } });
    const plan: ScheduledMessage = { ...input, id: "schedule", status: "active", cursor: 1000, runs: [] };
    expect(supportsScheduling("antigravity")).toBe(true);
    expect(validInput(input)).toBe(true);
    expect(validInput({ ...input, message: "/usage" })).toBe(false);
    expect(validPlan(plan)).toBe(false);
    expect(validPlan({ ...plan, antigravityAutoSend: true })).toBe(true);
  });

  it("rejects invalid rules, unknown harnesses, interactive slash commands, and malformed plans", () => {
    expect(supportsScheduling("claude")).toBe(true);
    expect(supportsScheduling("codex")).toBe(true);
    expect(supportsScheduling("kimi")).toBe(true);
    expect(supportsScheduling("plugin.custom-agent")).toBe(true);
    expect(supportsScheduling("unknown")).toBe(false);

    expect(validRule({ frequency: "daily", time: "24:00" })).toBe(false);
    expect(validRule({ frequency: "weekly", time: "09:00", weekdays: [] })).toBe(false);
    expect(validRule({ frequency: "monthly", time: "09:00", day: 32 })).toBe(false);

    expect(validInput(baseInput())).toBe(true);
    expect(validInput(baseInput({ message: "/btw check this" }))).toBe(false);
    expect(validInput(baseInput({ message: "/compact" }))).toBe(false);
    expect(validInput(baseInput({ cwd: "relative/path" }))).toBe(false);
    expect(validInput(baseInput({ title: "   " }))).toBe(false);

    const activePastOnce: ScheduledMessage = {
      ...baseInput({ rule: { frequency: "once", at: 1_000 } }),
      id: "sched-1",
      status: "active",
      cursor: 2_000,
      runs: [],
    };
    expect(dueAt(activePastOnce)).toBeNull();
    expect(validPlan(activePastOnce)).toBe(false);
    expect(validPlan({ ...activePastOnce, status: "completed" })).toBe(true);
  });

  it("validates session schedule targets requiring sessionId and stays backward compatible with legacy new-chat plans", () => {
    const sessionOnly = baseInput({ target: { kind: "session", sessionId: "sess-1" } });
    const both = baseInput({ target: { kind: "session", tabId: "tab-1", sessionId: "sess-1", title: "Existing chat" } });

    expect(isSessionSchedule(baseInput())).toBe(false);
    expect(isSessionSchedule(sessionOnly)).toBe(true);
    expect(validInput(sessionOnly)).toBe(true);
    expect(validInput(both)).toBe(true);

    expect(validTarget({ kind: "session" })).toBe(false);
    expect(validTarget({ kind: "session", tabId: "tab-1" })).toBe(false);
    expect(validTarget({ kind: "session", tabId: "", sessionId: "sess-1" })).toBe(false);
    expect(validTarget({ kind: "session", tabId: "__welcome__", sessionId: "sess-1" })).toBe(false);
    expect(validTarget({ kind: "session", sessionId: "   " })).toBe(false);
    expect(validTarget({ kind: "other", tabId: "tab-1", sessionId: "sess-1" })).toBe(false);
    expect(validTarget({ kind: "session", tabId: "tab-1", sessionId: "sess-1", title: 123 })).toBe(false);
    expect(validInput(baseInput({ target: { kind: "session", tabId: "__welcome__", sessionId: "sess-1" } }))).toBe(false);
    expect(validInput(baseInput({ target: { kind: "session", tabId: "tab-1" } as unknown as ScheduleInput["target"] }))).toBe(false);

    const legacyPlan: ScheduledMessage = {
      ...baseInput(),
      id: "legacy-1",
      status: "active",
      cursor: 1_000,
      runs: [{ at: 1_000, tabId: "tab-old", cwd: "/path/to/workspace", harness: "claude", status: "completed" }],
    };
    const targetedPlan: ScheduledMessage = {
      ...both,
      id: "targeted-1",
      status: "active",
      cursor: 1_000,
      runs: [{ id: "run-1", at: 1_000, tabId: "tab-1", cwd: "/path/to/workspace", harness: "claude", sessionId: "sess-1", status: "completed" }],
    };
    expect(validPlan(legacyPlan)).toBe(true);
    expect(validPlan(targetedPlan)).toBe(true);
  });
});
