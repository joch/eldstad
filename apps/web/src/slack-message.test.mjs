import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("stored webhook cards link bare HTTP URLs and preserve explicit links and code", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, ws: false },
    appType: "custom",
  });
  try {
    const { SlackMessage } = await server.ssrLoadModule("/src/slack-message.tsx");
    const markup = renderToStaticMarkup(createElement(SlackMessage, {
      fallback: "Alert",
      content: { text: [], cards: [{ parts: [
        { type: "heading", text: [{ type: "link", text: "Firing", href: "https://example.com/alerts" }] },
        { type: "text", text: [
          { type: "text", text: "Source: https://example.com/rule?orgId=1&view=details#history.\n" },
          { type: "text", text: "Silence: https://example.com/silence (or javascript:alert(1))\n" },
          { type: "code", text: "https://example.com/code" },
        ] },
        { type: "fields", fields: [[{ type: "bold", text: "https://example.com/runbook" }]] },
      ] }] },
    }));

    assert.match(markup, /href="https:\/\/example\.com\/alerts"[^>]*>Firing<\/a>/);
    assert.match(markup, /href="https:\/\/example\.com\/rule\?orgId=1&amp;view=details#history"[^>]*>[^<]+<\/a>\./);
    assert.match(markup, /href="https:\/\/example\.com\/silence"/);
    assert.match(markup, /<strong><a[^>]*href="https:\/\/example\.com\/runbook"/);
    assert.match(markup, /<code>https:\/\/example\.com\/code<\/code>/);
    assert.doesNotMatch(markup, /href="(?:javascript:|https:\/\/example\.com\/code)/);
  } finally {
    await server.close();
  }
});
