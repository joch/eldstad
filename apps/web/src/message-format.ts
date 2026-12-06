import type { MessageReference, TextSelection } from "@eldstad/protocol";

export { formatText, inlineFormatSpans, unescapeLinkLabel, webUrl, type MessageFormat, type TextSelection } from "@eldstad/protocol";

export function replaceDraftSelection(text: string, { start, end }: TextSelection, references: readonly MessageReference[], insertion: string) {
  const caret = start + insertion.length;
  const shift = caret - end;
  const nextReferences = references.flatMap((reference) => {
    if (reference.end <= start) return [reference];
    if (reference.start >= end) return [{ ...reference, start: reference.start + shift, end: reference.end + shift }];
    return [];
  });
  return {
    text: text.slice(0, start) + insertion + text.slice(end),
    references: nextReferences,
    edit: { start, end, insertion },
    selection: { start: caret, end: caret },
  };
}
