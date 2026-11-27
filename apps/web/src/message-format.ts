import type { MessageReference } from "@eldstad/protocol";

export type TextSelection = { start: number; end: number };
export type MessageFormat = "bold" | "italic" | "link" | "code";

type InlineFormatKind = "text" | "bold" | "italic" | "strong-emphasis" | "link";
type InlineFormatSpan = TextSelection & { kind: InlineFormatKind; href?: string };

// Keep the subset narrow. Ordinary prose, code blocks and imported integrations have their own rendering paths.
const inlineFormats = /(?<![\\*])(\*{1,3})(?![\s*])([^*]*?[^*\s])\1(?!\*)|(?<![\\!])\[((?:\\[\\\[\]]|[^\\\[\]\r\n])+)\]\((?:<([^>\s]+)>|([^()<>\s]+))\)/g;

export function webUrl(href: string): string | undefined {
  try {
    const url = new URL(href);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // The caller can render the label or ask for a valid URL.
  }
}

export function inlineFormatSpans(body: string, start: number, end: number, references: readonly MessageReference[] = [],
  code: readonly TextSelection[] = []): InlineFormatSpan[] {
  const spans: InlineFormatSpan[] = [];
  let offset = start;
  for (const match of body.slice(start, end).matchAll(inlineFormats)) {
    const [markup, delimiter, emphasis, label, angleHref, plainHref] = match;
    const entryStart = start + match.index;
    const href = delimiter ? undefined : webUrl(angleHref ?? plainHref);
    if (!delimiter && !href) continue;
    const entryEnd = entryStart + markup.length;
    const labelStart = entryStart + (delimiter?.length ?? 1);
    const labelEnd = labelStart + (emphasis ?? label).length;
    if (code.some((range) => range.start < entryEnd && range.end > entryStart
      && (range.start <= labelStart || range.end >= labelEnd))) continue;
    if (references.some((reference) => reference.start < entryEnd && reference.end > entryStart
      && (href || reference.start < labelStart || reference.end > labelEnd))) continue;
    if (offset < entryStart) spans.push({ kind: "text", start: offset, end: entryStart });

    if (delimiter) {
      const kind = delimiter.length === 1 ? "italic" : delimiter.length === 2 ? "bold" : "strong-emphasis";
      spans.push({ kind, start: labelStart, end: labelEnd });
    } else {
      spans.push({ kind: "link", href, start: labelStart, end: labelEnd });
    }
    offset = entryEnd;
  }
  if (offset < end) spans.push({ kind: "text", start: offset, end });
  return spans;
}

export function unescapeLinkLabel(label: string) {
  return label.replace(/\\([\\\[\]])/g, "$1");
}

export function formatText(text: string, selection: TextSelection, references: readonly MessageReference[],
  format: MessageFormat, link?: { href: string; label: string }) {
  let { start, end } = selection;
  for (const reference of references) {
    if (reference.end <= start || reference.start >= end) continue;
    start = Math.min(start, reference.start);
    end = Math.max(end, reference.end);
  }

  let selected = text.slice(start, end);
  let prefix: string;
  let suffix: string;
  const retainsReferences = format === "bold" || format === "italic";
  if (format === "link") {
    const href = link && webUrl(link.href);
    if (!link || !href || !link.label.trim()) return;
    selected = link.label.replace(/[\r\n]+/g, " ").replace(/[\\\[\]]/g, "\\$&");
    prefix = "[";
    suffix = /[()<>]/.test(href) ? `](<${href.replace(/>/g, "%3E")}>)` : `](${href})`;
  } else if (format === "code") {
    const longestRun = Math.max(0, ...Array.from(selected.matchAll(/`+/g), ([run]) => run.length));
    if (/[\r\n]/.test(selected)) {
      const fence = "`".repeat(Math.max(3, longestRun + 1));
      prefix = (start > 0 && text[start - 1] !== "\n" ? "\n" : "") + fence + "\n";
      suffix = "\n" + fence + (end < text.length && text[end] !== "\n" ? "\n" : "");
    } else {
      const delimiter = "`".repeat(longestRun + 1);
      const padded = selected.startsWith("`") || selected.endsWith("`")
        || selected.startsWith(" ") && selected.endsWith(" ") && Boolean(selected.trim());
      prefix = delimiter + (padded ? " " : "");
      suffix = (padded ? " " : "") + delimiter;
    }
  } else {
    const delimiter = format === "bold" ? "**" : "*";
    if (selected.trim()) {
      start += selected.length - selected.trimStart().length;
      end -= selected.length - selected.trimEnd().length;
      selected = text.slice(start, end);
    }
    const before = /\*+$/.exec(text.slice(0, start))?.[0].length;
    const after = /^\*+/.exec(text.slice(end))?.[0].length;
    if (selected && before && before <= 3 && after === before) {
      const removing = before === delimiter.length || before === 3;
      const next = "*".repeat(before + (removing ? -delimiter.length : delimiter.length));
      return replaceText(text, start - before, end + before, selected, next, next, references, true, next.length - before);
    }
    prefix = suffix = delimiter;
  }

  return replaceText(text, start, end, selected, prefix, suffix, references, retainsReferences, prefix.length);
}

function replaceText(text: string, start: number, end: number, selected: string, prefix: string, suffix: string,
  references: readonly MessageReference[], retainSelection: boolean, referenceShift: number) {
  const insertion = prefix + selected + suffix;
  const shift = insertion.length - (end - start);
  const nextReferences = references.flatMap((reference) => {
    if (reference.end <= start) return [reference];
    const delta = reference.start >= end ? shift : retainSelection ? referenceShift : undefined;
    return delta === undefined ? [] : [{ ...reference, start: reference.start + delta, end: reference.end + delta }];
  });
  return {
    text: text.slice(0, start) + insertion + text.slice(end), references: nextReferences,
    edit: { start, end, insertion }, selection: { start: start + prefix.length, end: start + prefix.length + selected.length },
  };
}
