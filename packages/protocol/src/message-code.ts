type CodePart = { kind: "text" | "code"; value: string };
type CodeSpan = { kind: CodePart["kind"]; start: number; end: number };

const OPEN_FENCE = /^ {0,3}(`{3,})[^`]*$/;
const CLOSE_FENCE = /^ {0,3}(`{3,})[ \t]*$/;

export function codeBlockSpans(body: string): CodeSpan[] {
  const lines = body.split(/\r\n?|\n/);
  const starts = [0, ...Array.from(body.matchAll(/\r\n?|\n/g), (match) => match.index + match[0].length)];
  const parts: CodeSpan[] = [];
  let textStart = 0;

  function span(kind: CodeSpan["kind"], first: number, through: number): CodeSpan {
    const start = starts[first]!;
    const last = through - 1;
    return { kind, start, end: first < through ? starts[last]! + lines[last]!.length : start };
  }

  function addText(through: number) {
    if (through > textStart) parts.push(span("text", textStart, through));
  }

  for (let opening = 0; opening < lines.length; opening++) {
    const delimiter = OPEN_FENCE.exec(lines[opening]!)?.[1];
    if (!delimiter) continue;

    let closing = opening + 1;
    while (closing < lines.length) {
      const candidate = CLOSE_FENCE.exec(lines[closing]!)?.[1];
      if (candidate && candidate.length >= delimiter.length) break;
      closing++;
    }
    if (closing === lines.length) break;

    addText(opening);
    parts.push(span("code", opening + 1, closing));
    textStart = closing + 1;
    opening = closing;
  }

  addText(lines.length);
  return parts;
}

export function inlineCodeSpans(text: string): CodeSpan[] {
  const parts: CodeSpan[] = [];
  let start = 0;
  for (const match of text.matchAll(/(?<!`)(`+)(?!`)([^\r\n]+?)(?<!`)\1(?!`)/g)) {
    if (match.index > start) parts.push({ kind: "text", start, end: match.index });
    const value = match[2]!;
    const padding = value.startsWith(" ") && value.endsWith(" ") && value.trim() ? 1 : 0;
    const valueStart = match.index + match[1]!.length;
    parts.push({ kind: "code", start: valueStart + padding, end: valueStart + value.length - padding });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ kind: "text", start, end: text.length });
  return parts;
}

export function parseCodeBlocks(body: string): CodePart[] {
  return codeBlockSpans(body).map(({ kind, start, end }) => ({ kind, value: body.slice(start, end).replace(/\r\n?/g, "\n") }));
}

export function parseInlineCode(text: string): CodePart[] {
  return inlineCodeSpans(text).map(({ kind, start, end }) => ({ kind, value: text.slice(start, end) }));
}

export function isCodeAtEnd(prefix: string): boolean {
  const lines = prefix.split(/\r\n?|\n/);
  let fenceLength = 0;
  for (const line of lines) {
    if (fenceLength) {
      const closing = CLOSE_FENCE.exec(line)?.[1];
      if (closing && closing.length >= fenceLength) fenceLength = 0;
    } else {
      fenceLength = OPEN_FENCE.exec(line)?.[1]?.length ?? 0;
    }
  }
  if (fenceLength) return true;

  let delimiterLength = 0;
  for (const [delimiter] of lines.at(-1)!.matchAll(/`+/g)) {
    if (delimiterLength === delimiter.length) delimiterLength = 0;
    else if (!delimiterLength) delimiterLength = delimiter.length;
  }
  return delimiterLength > 0;
}
