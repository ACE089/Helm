import { describe, expect, it } from "vitest";
import type { QuestionField, SessionEvent } from "../bridge/types";
import { createChatState, reduceChat } from "./reducer";
import { normalizeQuestions, questionValue, validQuestionValue } from "./questions";

describe("shared questions", () => {
  it("normalizes Claude multi-select and Codex secret questions", () => {
    const [claude] = normalizeQuestions([{ question: "Choose", multiSelect: true, options: [{ label: "A" }] }], "claude");
    expect(claude).toMatchObject({ id: "Choose", type: "array", isOther: true });
    expect(validQuestionValue(claude, ["A", "custom"], "claude")).toBe(true);
    const [codex] = normalizeQuestions([{ id: "secret", question: "Token", isSecret: true, isOther: false, options: [] }], "codex");
    expect(codex).toMatchObject({ id: "secret", isSecret: true, isOther: false });
    expect(validQuestionValue(codex, "  value  ", "codex")).toBe(true);
  });

  it("validates typed values, defaults and distinct machine values", () => {
    const field: QuestionField = { id: "items", question: "Items", type: "array", required: true,
      options: [{ label: "Same", value: "a,b" }, { label: "Same", value: "c" }], minItems: 1 };
    expect(validQuestionValue(field, ["a,b", "c"], "acp")).toBe(true);
    expect(validQuestionValue(field, ["a,b", "a,b"], "acp")).toBe(false);
    expect(validQuestionValue(field, ["Same"], "acp")).toBe(false);
    expect(validQuestionValue({ ...field, type: "boolean", default: false, options: [] }, false, "acp")).toBe(true);
    expect(validQuestionValue({ ...field, type: "integer", default: 0, options: [] }, 0, "acp")).toBe(true);
    expect(validQuestionValue({ ...field, type: "integer", options: [] }, 1.5, "acp")).toBe(false);
    expect(validQuestionValue({ ...field, required: false }, undefined, "acp")).toBe(true);
  });

  it("omits cleared optional inputs while preserving untouched defaults", () => {
    const field: QuestionField = { id: "items", question: "Items", type: "array", required: false,
      options: [{ label: "A", value: "a" }], minItems: 1 };
    expect(questionValue(field, [0], undefined, "", "acp", true)).toEqual(["a"]);
    expect(questionValue(field, [], undefined, "", "acp", true)).toBeUndefined();
    const defaultEmpty = { ...field, minItems: 0, default: [] };
    expect(questionValue(defaultEmpty, [], [], "", "acp", false)).toEqual([]);
    expect(questionValue(defaultEmpty, [], [], "", "acp", true)).toBeUndefined();
    expect(questionValue({ ...field, required: true }, [], undefined, "", "acp", true)).toEqual([]);
    const text: QuestionField = { id: "text", question: "Text", type: "string", required: false, options: [], minLength: 1 };
    expect(questionValue(text, undefined, "", "", "acp", true)).toBeUndefined();
    expect(questionValue({ ...text, minLength: 0 }, undefined, "", "", "acp", true)).toBe("");
    expect(questionValue({ ...text, type: "boolean" }, undefined, false, "", "acp", false)).toBe(false);
    expect(questionValue({ ...text, type: "integer" }, undefined, "", "", "acp", true)).toBeUndefined();
    expect(questionValue({ ...text, type: "integer" }, undefined, 0, "", "acp", false)).toBe(0);
  });

  it("adds and deduplicates live ACP questions and clears on cancellation", () => {
    const event: SessionEvent = { kind: "acp_question", requestId: "form", message: "Pick", questions: [
      { id: "flag", question: "Flag", type: "boolean", required: true, options: [], default: false },
    ] };
    let state = createChatState({ harness: "antigravity", status: "running" });
    state = reduceChat(state, event, 0);
    state = reduceChat(state, event, 0);
    expect(state.pending).toHaveLength(1);
    expect(state.pending[0].question).toMatchObject({ source: "acp", message: "Pick" });
    state = reduceChat(state, { kind: "permission_cancelled", requestId: "form" }, 0);
    expect(state.pending).toHaveLength(0);
    state = reduceChat(state, { kind: "local_acp_replay" }, 0);
    expect(reduceChat(state, event, 0).pending).toHaveLength(0);
  });
});
