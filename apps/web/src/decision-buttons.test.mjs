import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("integration choices stay in chat and only pending, authorized requests have controls", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, ws: false },
    appType: "custom",
  });
  try {
    const { DecisionButtons } = await server.ssrLoadModule("/src/decision-buttons.tsx");
    const render = (overrides = {}) => renderToStaticMarkup(createElement(DecisionButtons, {
      messageId: "test-message", dateTime: new Intl.DateTimeFormat(),
      decision: {
        choices: [{ id: "yes", label: "Approve once", style: "primary" }, { id: "no", label: "Deny", style: "danger" }],
        expiresAt: "2030-01-01T10:00:00Z", state: "pending", canDecide: true, choiceId: null,
        ...overrides,
      },
    }));
    const pending = render();
    assert.match(pending, /<button type="button"[^>]*>Approve once<\/button>/);
    assert.match(pending, /<button type="button"[^>]*>Deny<\/button>/);
    assert.doesNotMatch(pending, /href|test-message/);
    for (const [decision, label] of [
      [{ canDecide: false }, "Awaiting response"],
      [{ state: "resolved", choiceId: "no" }, "Recorded · <strong>Deny</strong>"],
      [{ state: "expired" }, "Request expired"],
      [{ state: "revoked" }, "Request revoked"],
    ]) {
      const output = render(decision);
      assert.ok(output.includes(label));
      assert.doesNotMatch(output, /<button/);
    }
  } finally {
    await server.close();
  }
});
