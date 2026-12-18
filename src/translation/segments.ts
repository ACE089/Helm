// Mask literal fragments before translation. Long literals and code blocks stay local.
const code = /~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)|``[^`]*(?:``|$)|`[^`]*(?:`|$)|(?:^|\n)[ \t]*\$ [^\n]+/;
const path = /https?:\/\/[^\s<>"，。]*[\w/#=-]|(?:\b[\w.@-]+|[.~]*)\/[\w./@-]*[\w-]|\b(?:[\w-]+\.)+[\w-]+\b/;
const identifier = /\b(?:\w*_\w+|[a-z]+[A-Z]\w*|[A-Z][A-Z_0-9]+)\b(?:\(\))?|\b[A-Za-z_]\w*\([^()\n]*\)|\*\*|~~/;
const literal = new RegExp([code, path, identifier].map(r => r.source).join("|"), "g");

export function prepare(text: string) {
  const fragments: string[] = [];
  const masked = text.replace(literal, value => {
    const index = fragments.push(value) - 1;
    return "__H" + index + "__";
  });
  if (!/\p{L}/u.test(masked.replace(/__H\d+__/g, ""))) return null;
  return {
    masked,
    restore(output: string) {
      const used = new Set<number>();
      const restored = output.trim().replace(/__H(\d+)__/g, (_, id) => {
        const index = Number(id);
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
export function splitSegments(text: string, paragraph: boolean, flush: boolean): string[] {
  const parts: string[] = [];
  const boundaries = paragraph ? /\n+/gu : /\n+|[。！？…]+|[.!?]+(?=\s|$)/gu;
  let start = 0;
  function take(end: number) {
    if (end > start) parts.push(text.slice(start, end));
    start = end;
  }
  function limit(end: number) {
    while (end - start > 500) {
      const space = text.lastIndexOf(" ", start + 500);
      let cut = space > start + 250 ? space : start + 500;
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
    if (offset - start > 500 || fence?.length === 3) take(match.index);
    if (token.length > 500 || fence?.length === 3) take(offset);
  }
  prose(text.length);
  if (flush) take(text.length);
  return parts;
}
