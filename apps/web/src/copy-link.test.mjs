import assert from "node:assert/strict";
import test from "node:test";
import { copyLink, messageDestination } from "./copy-link.ts";

test("copy preserves thread context for parents and exact targets for replies", () => {
  const parent = { id: "parent", threadId: null };
  const reply = { id: "reply", threadId: "parent" };
  assert.deepEqual(messageDestination(parent, false), { kind: "messages", id: "parent" });
  assert.deepEqual(messageDestination(parent, true), { kind: "threads", id: "parent" });
  assert.deepEqual(messageDestination(reply, true), { kind: "messages", id: "reply" });
  assert.deepEqual(messageDestination(parent, false, "room"), { kind: "shared", id: "room", messageId: "parent" });
  assert.deepEqual(messageDestination(parent, true, "room"), { kind: "shared", id: "room", threadId: "parent" });
  assert.deepEqual(messageDestination(reply, true, "room"), { kind: "shared", id: "room", threadId: "parent", messageId: "reply" });
});

const url = "https://example.test/messages/parent";

test("a successful clipboard write needs no fallback", async () => {
  const writes = [];
  assert.equal(await copyLink(url, { writeText: async value => writes.push(value) }, null), true);
  assert.deepEqual(writes, [url]);
});

test("a denied or missing clipboard writes only the URL and removes its copy handler", async () => {
  for (const clipboard of [undefined, { writeText: async () => { throw new Error("denied"); } }]) {
    const doc = new EventTarget();
    const writes = [];
    const event = new Event("copy", { cancelable: true });
    event.clipboardData = { setData: (...args) => writes.push(args) };
    doc.execCommand = command => command === "copy" && !doc.dispatchEvent(event);
    assert.equal(await copyLink(url, clipboard, doc), true);
    doc.dispatchEvent(event);
    assert.deepEqual(writes, [["text/plain", url]]);
  }
});

test("offer manual copy when the command fails or never supplies clipboard data", async () => {
  for (const result of [true, false, new Error("blocked")]) {
    const doc = new EventTarget();
    doc.execCommand = () => {
      if (result instanceof Error) throw result;
      return result;
    };
    assert.equal(await copyLink(url, undefined, doc), false);
    assert.equal(doc.dispatchEvent(new Event("copy", { cancelable: true })), true);
  }
});
