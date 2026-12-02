// Helpers for the closing scene, which shows the Overview scene's own source.

/**
 * The 0-based line where each entry of the `TIMELINE` array starts, in order.
 * An entry starts with `{ at:`; the array ends at the first line that is `];`.
 */
export function timelineLines(source: string): number[] {
  const lines = source.split("\n");
  const start = lines.findIndex((l) => /\bTIMELINE\b.*=\s*\[\s*$/.test(l));
  if (start < 0) return [];
  const out: number[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\];/.test(lines[i])) break;
    if (/^\s*\{\s*at:/.test(lines[i])) out.push(i);
  }
  return out;
}

export type Token = { text: string; kind: "plain" | "keyword" | "string" | "number" | "comment" | "punct" };

const KEYWORDS = new Set([
  "import", "from", "export", "const", "return", "type", "function", "as", "new",
]);

/** A small tokenizer for syntax colours: good enough for the TSX shown on screen. */
export function tokenize(line: string): Token[] {
  const out: Token[] = [];
  const re = /(https?:\/\/[^\s"'\\]+)|(\/\/.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)|([{}()[\];,.:<>=/+*?!&|-]+)|(\s+)/g;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), kind: "plain" });
    const [text, url, comment, str, num, word, punct] = m;
    if (url) out.push({ text, kind: "plain" });
    else if (comment) out.push({ text, kind: "comment" });
    else if (str) out.push({ text, kind: "string" });
    else if (num) out.push({ text, kind: "number" });
    else if (word) out.push({ text, kind: KEYWORDS.has(word) ? "keyword" : "plain" });
    else if (punct) out.push({ text, kind: "punct" });
    else out.push({ text, kind: "plain" });
    last = re.lastIndex;
    if (m[0] === "") re.lastIndex++;
  }
  if (last < line.length) out.push({ text: line.slice(last), kind: "plain" });
  return out;
}
