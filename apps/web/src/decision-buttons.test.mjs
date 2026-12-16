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
    const { DecisionButtons, DecisionContent } = await server.ssrLoadModule("/src/decision-buttons.tsx");
    const body = "**Owner** Mira\n*Review* `a < b`\n```\n  echo '<tag>'\n```\n[Guide](https://example.test/guide)";
    const content = renderToStaticMarkup(createElement(DecisionContent, { heading: "<Team> **review**", body }));
    assert.match(content, /<h3>&lt;Team&gt; \*\*review\*\*<\/h3>/);
    assert.match(content, /<strong>Owner<\/strong>/);
    assert.match(content, /<em>Review<\/em>/);
    assert.match(content, /<code>a &lt; b<\/code>/);
    assert.match(content, /<pre [^>]*><code>  echo .*&lt;tag&gt;/);
    assert.ok(content.includes('href="https://example.test/guide"'));
    assert.doesNotMatch(renderToStaticMarkup(createElement(DecisionContent, { body: "Plain" })), /<h3/);

    const render = (overrides = {}) => renderToStaticMarkup(createElement(DecisionButtons, {
      messageId: "test-message", dateTime: new Intl.DateTimeFormat(),
      decision: {
        choices: [{ id: "yes", label: "Approve once", style: "primary" }, { id: "no", label: "Deny", style: "danger" }],
        expiresAt: "2030-01-01T10:00:00Z", state: "pending", canDecide: true, choiceId: null,
        ...overrides,
      },
    }));
    const live = {
      requestId: "child", text: "Window <open>", choices: [{ id: "end", label: "End window" }],
      state: "pending", canDecide: true, expiresAt: "2030-01-01T10:00:00Z",
      events: [
        { eventId: "a", stage: "start", text: "echo <script>" },
        { eventId: "b", stage: "start", text: "sleep 10" },
        { eventId: "a", stage: "exit", text: "Exit 0" },
        { eventId: "c", stage: "launch-error", text: "Missing file" },
      ],
    };
    const windowCard = overrides => render({ state: "resolved", choiceId: "yes", live: { ...live, ...overrides } });
    const active = windowCard({});
    assert.match(active, /Recorded · <strong>Approve once.*Window &lt;open&gt;.*<button[^>]*>End window/);
    assert.match(active, /echo &lt;script&gt;.*Exit 0.*sleep 10.*Running.*Missing file/);
    assert.equal(active.match(/<li>/g)?.length, 3);
    assert.doesNotMatch(windowCard({ canDecide: false }), /<button/);
    for (const [state, label] of [["expired", "Window expired"], ["revoked", "Window closed"], ["resolved", "Window ended"]]) {
      const closed = windowCard({ state, choiceId: "end" });
      assert.ok(closed.includes(label));
      assert.doesNotMatch(closed, /<button/);
    }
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
