type CodePart = { kind: "text" | "code"; value: string };

const OPEN_FENCE = /^ {0,3}(`{3,})[^`]*$/;
const CLOSE_FENCE = /^ {0,3}(`{3,})[ \t]*$/;

export function parseCodeBlocks(body: string): CodePart[] {
  const lines = body.split(/\r\n?|\n/);
  const parts: CodePart[] = [];
  let textStart = 0;

  function addText(through: number) {
    if (through > textStart) parts.push({ kind: "text", value: lines.slice(textStart, through).join("\n") });
  }

  for (let opening = 0; opening < lines.length; opening++) {
    const delimiter = OPEN_FENCE.exec(lines[opening])?.[1];
    if (!delimiter) continue;

    let closing = opening + 1;
    while (closing < lines.length) {
      const candidate = CLOSE_FENCE.exec(lines[closing])?.[1];
      if (candidate && candidate.length >= delimiter.length) break;
      closing++;
    }
    if (closing === lines.length) break;

    addText(opening);
    parts.push({ kind: "code", value: lines.slice(opening + 1, closing).join("\n") });
    textStart = closing + 1;
    opening = closing;
  }

  addText(lines.length);
  return parts;
}

export function parseInlineCode(text: string): CodePart[] {
  const parts: CodePart[] = [];
  let start = 0;
  for (const match of text.matchAll(/(?<!`)(`+)(?!`)([^\r\n]+?)(?<!`)\1(?!`)/g)) {
    if (match.index > start) parts.push({ kind: "text", value: text.slice(start, match.index) });
    const value = match[2];
    const trimPadding = value.startsWith(" ") && value.endsWith(" ") && value.trim();
    parts.push({ kind: "code", value: trimPadding ? value.slice(1, -1) : value });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ kind: "text", value: text.slice(start) });
  return parts;
}
