import type { QuestionField, QuestionValue } from "../bridge/types";

export function normalizeQuestions(raw: unknown, source: "claude" | "codex"): QuestionField[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): QuestionField[] => {
    if (!item || typeof item !== "object" || typeof item.question !== "string") return [];
    const id = source === "codex" && typeof item.id === "string" ? item.id : item.question;
    const options = Array.isArray(item.options) ? item.options.flatMap((option: unknown) => {
      if (!option || typeof option !== "object" || !("label" in option) || typeof option.label !== "string") return [];
      const description = "description" in option && typeof option.description === "string" ? option.description : undefined;
      return [{ label: option.label, value: option.label, ...(description ? { description } : {}) }];
    }) : [];
    return [{ id, question: item.question, options, type: source === "claude" && item.multiSelect === true ? "array" : "string",
      required: true, isOther: source === "claude" || item.isOther === true, isSecret: item.isSecret === true }];
  });
}

export function questionValue(
  field: QuestionField, selected: number[] | undefined, raw: QuestionValue | undefined,
  other: string, source: "claude" | "codex" | "acp", touched: boolean,
): QuestionValue | undefined {
  if (field.options.length) {
    const picked = selected ?? [];
    const choices = picked.filter(index => index >= 0).map(index => field.options[index].value);
    if (picked.includes(-1) && other.trim()) choices.push(source === "codex" ? other : other.trim());
    if (!picked.length) return field.type === "array" && selected !== undefined
      && (field.required || (!touched && Array.isArray(field.default) && field.default.length === 0)) ? [] : undefined;
    if (picked.includes(-1) && !other.trim()) return undefined;
    return field.type === "array" ? choices : choices[0];
  }
  if (field.type === "array" && field.isOther && typeof raw === "string") return raw.trim() ? [raw.trim()] : undefined;
  if (!field.required && raw === "" && field.minLength) return undefined;
  if (field.type === "number" || field.type === "integer") {
    if (typeof raw === "string") return raw.trim() === "" ? undefined : Number(raw);
  }
  return typeof raw === "string" && source === "claude" ? raw.trim() : raw;
}

export function validQuestionValue(field: QuestionField, value: QuestionValue | undefined, source: "claude" | "codex" | "acp"): boolean {
  if (value === undefined) return !field.required;
  if (field.type === "string") {
    if (typeof value !== "string" || (source !== "acp" && !value.trim())) return false;
    if (field.minLength !== undefined && [...value].length < field.minLength) return false;
    if (field.maxLength !== undefined && [...value].length > field.maxLength) return false;
    return !field.options.length || field.isOther === true || field.options.some(option => option.value === value);
  }
  if (field.type === "array") {
    if (!Array.isArray(value) || (source !== "acp" && value.length === 0) || new Set(value).size !== value.length) return false;
    if (field.minItems !== undefined && value.length < field.minItems) return false;
    if (field.maxItems !== undefined && value.length > field.maxItems) return false;
    return field.isOther === true || value.every(item => field.options.some(option => option.value === item));
  }
  if (field.type === "boolean") return typeof value === "boolean";
  return typeof value === "number" && Number.isFinite(value)
    && (field.type !== "integer" || Number.isSafeInteger(value))
    && (field.minimum === undefined || value >= field.minimum)
    && (field.maximum === undefined || value <= field.maximum);
}
