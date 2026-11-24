import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCodeBlocks, parseInlineCode } from "./message-code.ts";

test("inline code uses matching delimiters and leaves ordinary text and unmatched ticks intact", () => {
  assert.deepEqual(parseInlineCode("Run `git status`, or print `` `literal` ``. A trailing ` stays."), [
    { kind: "text", value: "Run " },
    { kind: "code", value: "git status" },
    { kind: "text", value: ", or print " },
    { kind: "code", value: "`literal`" },
    { kind: "text", value: ". A trailing ` stays." },
  ]);
  assert.deepEqual(parseInlineCode("A line with `an opener\nand a closer`."), [
    { kind: "text", value: "A line with `an opener\nand a closer`." },
  ]);
});

test("fenced code keeps line breaks, indentation, and literal markup", () => {
  const text = [
    "Before", "```js", "  const value = '<b>';", "", "  console.log(value);", "```", "After",
  ].join("\r\n");
  assert.deepEqual(parseCodeBlocks(text), [
    { kind: "text", value: "Before" },
    { kind: "code", value: "  const value = '<b>';\n\n  console.log(value);" },
    { kind: "text", value: "After" },
  ]);
});

test("a shorter delimiter stays inside a block and a longer delimiter can close it", () => {
  const text = ["````", "```sh", "echo yes", "```", "`````"].join("\n");
  assert.deepEqual(parseCodeBlocks(text), [{ kind: "code", value: "```sh\necho yes\n```" }]);
});

test("unclosed fences stay literal and ordinary line breaks survive", () => {
  const body = "Text\n\n````\ncode\n```";
  assert.deepEqual(parseCodeBlocks(body), [{ kind: "text", value: body }]);
  assert.deepEqual(parseCodeBlocks("Line one\n\nLine two"), [{ kind: "text", value: "Line one\n\nLine two" }]);
});
