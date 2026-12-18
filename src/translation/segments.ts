// Mask literal fragments before translation. Long literals and code blocks stay local.
const code = /~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)|``[^`]*(?:``|$)|`[^`]*(?:`|$)|(?:^|\n)[ \t]*\$ [^\n]+/;
const path = /https?:\/\/[^\s<>"，。]*[\w/#=-]|(?:\b[\w.@-]+|[.~]*)\/[\w./@-]*[\w-]|\b(?:[\w-]+\.)+[\w-]+\b/;
const identifier = /\b(?:\w*_\w+|[a-z]+[A-Z]\w*|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\b(?:\(\))?|\b[A-Za-z_]\w*\([^()\n]*\)/;
const literal = new RegExp([code, path, identifier].map(r => r.source).join("|"), "g");
const placeholder = /(?:_|＿){1,2}\s*[HhＨｈ]\s*([0-9０-９]+)\s*(?:_|＿){1,2}/g;

function normalizeDigits(raw: string): number {
  let value = 0;
  for (const ch of raw) {
    const codePoint = ch.charCodeAt(0);
    const digit = codePoint >= 0xff10 && codePoint <= 0xff19 ? codePoint - 0xff10 : codePoint - 48;
    value = value * 10 + digit;
  }
  return value;
}

export function prepare(text: string) {
  const fragments: string[] = [];
  const masked = text.replace(literal, value => {
    const index = fragments.push(value) - 1;
    return "__H" + index + "__";
  });
  if (!/\p{L}/u.test(masked.replace(/__H\d+__/g, ""))) return null;
  return {
    masked,
    hasPlaceholders: fragments.length > 0,
    hasCode: fragments.some(fragment => /^(?:```|~~~|`|\s*\$ )/.test(fragment)),
    restore(output: string) {
      const used = new Set<number>();
      const restored = output.trim().replace(placeholder, (_, id: string) => {
        const index = normalizeDigits(id);
        if (index >= fragments.length || used.has(index)) throw new Error("Invalid placeholder");
        used.add(index);
        return fragments[index];
      });
      if (used.size !== fragments.length || !restored) throw new Error("Incomplete translation");
      return restored;
    },
  };
}

// Return only complete units. The caller retains the remaining suffix until idle or done.
export function splitSegments(text: string, paragraph: boolean, flush: boolean, maxChunk?: number): string[] {
  const limitSize = maxChunk ?? (paragraph ? 1200 : 500);
  const parts: string[] = [];
  const boundaries = paragraph ? /\n+/gu : /\n+|[。！？…]+|[.!?]+(?=\s|$)/gu;
  let start = 0;
  function take(end: number) {
    if (end > start) parts.push(text.slice(start, end));
    start = end;
  }
  function limit(end: number) {
    while (end - start > limitSize) {
      const windowEnd = start + limitSize;
      const sentence = paragraph ? text.lastIndexOf(". ", windowEnd) : -1;
      const space = text.lastIndexOf(" ", windowEnd);
      let cut =
        sentence > start + Math.floor(limitSize * 0.45)
          ? sentence + 1
          : space > start + Math.floor(limitSize * 0.5)
            ? space
            : windowEnd;
      if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
      take(cut);
    }
  }
  let offset = 0;
  function prose(end: number) {
    for (const match of text.slice(offset, end).matchAll(boundaries)) {
      const next = offset + match.index + match[0].length;
      limit(next);
      take(next);
    }
    limit(end);
  }
  for (const match of text.matchAll(literal)) {
    const token = match[0];
    prose(match.index);
    offset = match.index + token.length;
    const fence = token.match(/^(`+|~~~)/)?.[0];
    if (fence && (token.length < fence.length * 2 || !token.endsWith(fence))) {
      take(match.index);
      return parts;
    }
    if (offset - start > limitSize || fence?.length === 3) take(match.index);
    if (token.length > limitSize || fence?.length === 3) take(offset);
  }
  prose(text.length);
  if (flush) take(text.length);
  return parts;
}

const cjkTail = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。！？；：，、）】》」』]$/u;
const cjkHead = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}（【《「『]/u;

export function joinSegments(parts: string[], targetLanguage: string): string {
  if (parts.length <= 1) return parts[0] ?? "";
  const isCjk = targetLanguage === "zh-CN" || targetLanguage === "zh-TW" || targetLanguage === "ja";
  if (!isCjk) return parts.join("");
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part.startsWith(" ") && !part.startsWith("  ") && cjkTail.test(out) && cjkHead.test(part.slice(1))) {
      out += part.slice(1);
    } else {
      out += part;
    }
  }
  return out;
}
