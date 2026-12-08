import assert from "node:assert/strict";
import test from "node:test";
import { channelTopicLinks } from "./channel-topic.ts";

function visibleText(topic) {
  let end = 0;
  let text = "";
  for (const link of channelTopicLinks(topic)) {
    text += topic.slice(end, link.start) + link.label;
    end = link.end;
  }
  return text + topic.slice(end);
}

test("topics display only labeled Markdown web links and preserve surrounding text", () => {
  const topic = String.raw`Read [A & B \[Room\]](https://example.test/guide_(new)?q=A%26B&ref=topic) and [Team](http://example.test/team). **Plain**`;
  const links = channelTopicLinks(topic);
  assert.deepEqual(links.map(({ label, href }) => [label, href]), [
    ["A & B [Room]", "https://example.test/guide_(new)?q=A%26B&ref=topic"],
    ["Team", "http://example.test/team"],
  ]);
  assert.equal(visibleText(topic), "Read A & B [Room] and Team. **Plain**");
});

test("malformed links, images, HTML and unsupported URLs stay literal", () => {
  const topic = String.raw`<em>Text</em> ![Image](https://example.test/img) \[Escaped](https://example.test) [File](file:///topic) [Unsafe](javascript:alert) [Credentials](https://name:pass@example.test/) [Missing host](https://) [Missing slashes](https:example.test) [Open](https://example.test`;
  assert.deepEqual(channelTopicLinks(topic), []);
  assert.equal(visibleText(topic), topic);
  assert.deepEqual(channelTopicLinks(""), []);
});

test("an invalid link leaves the adjacent valid link available", () => {
  const topic = "[Broken](http://) then [Guide](<https://example.test/guide_(new)>)";
  assert.equal(visibleText(topic), "[Broken](http://) then Guide");
  assert.equal(channelTopicLinks(topic)[0].href, "https://example.test/guide_(new)");
});
