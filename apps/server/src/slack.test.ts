import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeSlackPayload } from "./slack.js";
import { WebhookPayloadError as SlackPayloadError } from "./webhook-payload.js";

test("reads Slack inline styling, entities, and links while keeping Slack mentions inert", () => {
  const { body, content } = normalizeSlackPayload({
    text: "Deploy *ready* _now_ ~old~ `app_web` &amp; <https://ci.example.test/run?a=1&amp;b=2|build> <!here> <@U123|Ava> <#C1|releases>",
  });
  assert.equal(body, "Deploy ready now old app_web & build @here @Ava #releases");
  assert.deepEqual(content, {
    text: [
      { type: "text", text: "Deploy " },
      { type: "bold", text: "ready" },
      { type: "text", text: " " },
      { type: "italic", text: "now" },
      { type: "text", text: " " },
      { type: "strike", text: "old" },
      { type: "text", text: " " },
      { type: "code", text: "app_web" },
      { type: "text", text: " & " },
      { type: "link", text: "build", href: "https://ci.example.test/run?a=1&b=2" },
      { type: "text", text: " @here @Ava #releases" },
    ],
    cards: [],
  });
});

test("renders the selected Block Kit parts and keeps their supplied summary for plain text", () => {
  const { body, content } = normalizeSlackPayload({
    text: "Deploy v2 succeeded",
    blocks: [
      { type: "header", text: { type: "plain_text", text: "Deploy v2" } },
      { type: "section", text: { type: "mrkdwn", text: "Build *passed*" }, fields: [
        { type: "mrkdwn", text: "*Environment*\nStaging" },
        { type: "plain_text", text: "a1b2c3" },
      ] },
      { type: "context", elements: [
        { type: "plain_text", text: "GitHub Actions" },
        { type: "mrkdwn", text: "1m 30s" },
      ] },
      { type: "divider" },
      { type: "actions", elements: [
        { type: "button", text: { type: "plain_text", text: "View run" }, url: "https://ci.example.test/run/2" },
        { type: "button", text: { type: "plain_text", text: "Rerun" }, action_id: "rerun" },
      ] },
    ],
  });
  assert.equal(body, "Deploy v2 succeeded");
  assert.deepEqual(content, {
    text: [],
    cards: [{
      parts: [
        { type: "heading", text: [{ type: "text", text: "Deploy v2" }] },
        { type: "text", text: [{ type: "text", text: "Build " }, { type: "bold", text: "passed" }] },
        { type: "fields", fields: [
          [{ type: "bold", text: "Environment" }, { type: "text", text: "\nStaging" }],
          [{ type: "text", text: "a1b2c3" }],
        ] },
        { type: "context", text: [{ type: "text", text: "GitHub Actions · 1m 30s" }] },
        { type: "divider" },
        { type: "link", label: "View run", href: "https://ci.example.test/run/2" },
      ],
    }],
  });
});

test("supports legacy alert attachments including fallback, formatting flags, and title links", () => {
  const payload = {
    attachments: [{
      fallback: "API latency threshold exceeded",
      pretext: "Page *on-call*",
      title: "API latency",
      title_link: "https://monitoring.example.test/alert/10",
      text: "*p99* is above 800ms",
      mrkdwn_in: ["text"],
      color: "danger",
      fields: [{ title: "Severity", value: "critical", short: true }],
      actions: [{ type: "button", text: "Runbook", url: "https://monitoring.example.test/runbook" }],
      footer: "Monitoring",
    }],
  };
  const { body, content } = normalizeSlackPayload(payload);
  assert.equal(body, "API latency threshold exceeded");
  assert.deepEqual(content.cards, [{
    color: "#a30200",
    parts: [
      { type: "text", text: [{ type: "text", text: "Page *on-call*" }] },
      { type: "heading", text: [{ type: "link", text: "API latency", href: "https://monitoring.example.test/alert/10" }] },
      { type: "text", text: [{ type: "bold", text: "p99" }, { type: "text", text: " is above 800ms" }] },
      { type: "fields", fields: [[{ type: "bold", text: "Severity\n" }, { type: "text", text: "critical" }]] },
      { type: "link", label: "Runbook", href: "https://monitoring.example.test/runbook" },
      { type: "context", text: [{ type: "text", text: "Monitoring" }] },
    ],
  }]);
  assert.deepEqual(normalizeSlackPayload({ ...payload, text: "New alert" }).content.text, [{ type: "text", text: "New alert" }]);
});

test("derives a readable summary from supported parts and shows fallback when necessary", () => {
  assert.equal(normalizeSlackPayload({
    blocks: [
      { type: "header", text: { type: "plain_text", text: "A heading" } },
      { type: "section", fields: [{ type: "mrkdwn", text: "*Team:* deploy" }] },
    ],
  }).body, "A heading\nTeam: deploy");
  assert.deepEqual(normalizeSlackPayload({
    text: "Original fallback",
    blocks: [{ type: "image", image_url: "https://ci.example.test/chart" }, { type: "divider" }],
  }), { body: "Original fallback", content: { text: [{ type: "text", text: "Original fallback" }], cards: [] } });
  assert.deepEqual(normalizeSlackPayload({ attachments: [{ fallback: "Attachment fallback" }] }), {
    body: "Attachment fallback",
    content: { text: [], cards: [{ parts: [{ type: "text", text: [{ type: "text", text: "Attachment fallback" }] }] }] },
  });
});

test("does not convert unsafe URLs, escaped angle text, or unsupported actions to links", () => {
  const { content } = normalizeSlackPayload({
    text: "Look &lt;https://example.test&gt; <javascript:alert(1)|Click> <!channel>",
    attachments: [{
      color: "url(https://example.test)",
      title: "Alert",
      title_link: "https://person:password@example.test/",
      actions: [
        { type: "button", text: "Unsupported", url: "data:text/html,unsafe" },
        { type: "button", text: "Non-web", url: "ftp://example.test/" },
        { type: "button", text: "Interactive", name: "approve", value: "1" },
      ],
    }],
  });
  assert.deepEqual(content, {
    text: [{ type: "text", text: "Look <https://example.test> <javascript:alert(1)|Click> @channel" }],
    cards: [{ parts: [{ type: "heading", text: [{ type: "text", text: "Alert" }] }] }],
  });
  assert.equal(normalizeSlackPayload({ mrkdwn: false, text: "> *literal* <!here> &#35;" }).body, "> *literal* <!here> &#35;");
});

test("rejects invalid input and messages without visible content", () => {
  const check = (code: string) => (error: unknown) => error instanceof SlackPayloadError && error.code === code;
  for (const value of [null, [], "text", { text: "Hello", thread_ts: null }, { text: "Hello", thread_ts: "" }, { text: "Hello", thread_ts: "1.23" }]) {
    assert.throws(() => normalizeSlackPayload(value), check("invalid_payload"));
  }
  for (const value of [{}, { text: "  \n" }, { blocks: [{ type: "divider" }] }, { attachments: [{ color: "good" }] }]) {
    assert.throws(() => normalizeSlackPayload(value), check("no_text"));
  }
  assert.equal(normalizeSlackPayload({ text: "Hello", thread_ts: undefined }).body, "Hello");
});

test("bounds normalized content and rejects strings that PostgreSQL cannot store", () => {
  const invalid = (error: unknown) => error instanceof SlackPayloadError && error.code === "invalid_payload";
  assert.throws(() => normalizeSlackPayload({ text: "a".repeat(8001) }), invalid);
  assert.throws(() => normalizeSlackPayload({ attachments: [{ text: "one\u0000two" }] }), invalid);
  assert.throws(() => normalizeSlackPayload({ text: "unpaired surrogate \ud800" }), invalid);
  assert.throws(() => normalizeSlackPayload({ blocks: Array.from({ length: 51 }, () => ({ type: "divider" })) }), invalid);
  assert.throws(() => normalizeSlackPayload({ text: "summary", blocks: Array.from({ length: 3 }, () => ({
    type: "section",
    text: { type: "plain_text", text: "x".repeat(5500) },
  })) }), invalid);
  assert.equal(normalizeSlackPayload({ text: "Deployed ✅" }).body, "Deployed ✅");
});
