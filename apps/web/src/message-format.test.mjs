import assert from "node:assert/strict";
import test from "node:test";
import { parseCodeBlocks, parseInlineCode } from "./message-code.ts";
import { formatText, inlineFormatSpans, unescapeLinkLabel } from "./message-format.ts";

test("formatting selected text preserves the identity and offsets of mentions", () => {
  const text = "Hi @Nora and #releases";
  const person = { kind: "user", id: "nora", start: 3, end: 8 };
  const channel = { kind: "channel", id: "releases", start: 13, end: 22 };
  const bold = formatText(text, { start: 4, end: 8 }, [person, channel], "bold");
  assert.equal(bold.text, "Hi **@Nora** and #releases");
  assert.deepEqual(bold.references, [{ ...person, start: 5, end: 10 }, { ...channel, start: 17, end: 26 }]);
  const emphasis = formatText(bold.text, bold.selection, bold.references, "italic");
  assert.equal(emphasis.text, "Hi ***@Nora*** and #releases");
  assert.deepEqual(formatText(emphasis.text, emphasis.selection, emphasis.references, "bold").selection, { start: 4, end: 9 });
  assert.deepEqual(inlineFormatSpans(bold.text, 0, bold.text.length, bold.references).at(1), { kind: "bold", start: 5, end: 10 });
});

test("formatting inserts safe links and renders malformed or unsafe URLs as text", () => {
  const fragments = formatText("Run the (test)", { start: 8, end: 14 }, [], "link", {
    label: "[test]", href: "https://example.com/run(test)",
  });
  const link = inlineFormatSpans(fragments.text, 0, fragments.text.length).at(1);
  assert.equal(link.href, "https://example.com/run(test)");
  assert.equal(unescapeLinkLabel(fragments.text.slice(link.start, link.end)), "[test]");
  const unsafe = "[script](javascript:alert) [credentials](https://you:pass@example.com/)";
  assert.deepEqual(inlineFormatSpans(unsafe, 0, unsafe.length), [{ kind: "text", start: 0, end: unsafe.length }]);
  assert.equal(formatText("", { start: 0, end: 0 }, [], "link", { href: "file:///etc/hosts", label: "Hosts" }), undefined);
});

test("code formatting leaves a valid span or fenced block and removes mentions within it", () => {
  const inline = formatText("Run `y` now", { start: 4, end: 7 }, [], "code");
  assert.deepEqual(parseInlineCode(inline.text).at(1), { kind: "code", value: "`y`" });
  const fenced = formatText("Run:\n@Nora\nhello\nDone", { start: 5, end: 16 }, [{ kind: "user", id: "nora", start: 5, end: 10 }], "code");
  assert.deepEqual(parseCodeBlocks(fenced.text).at(1), { kind: "code", value: "@Nora\nhello" });
  assert.deepEqual(fenced.references, []);
  const literal = "`**sample**`";
  assert.deepEqual(inlineFormatSpans(literal, 0, literal.length, [], [{ start: 1, end: literal.length - 1 }]), [
    { kind: "text", start: 0, end: literal.length },
  ]);
});
