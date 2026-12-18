import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("provider sign-in actions are primary, with separate account linking controls", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, ws: false },
    appType: "custom",
  });
  try {
    const { CompanySsoAction } = await server.ssrLoadModule("/src/company-sso.tsx");
    const { GoogleAction } = await server.ssrLoadModule("/src/google-auth.tsx");
    const render = (component, props) => renderToStaticMarkup(createElement(component, {
      intent: "signin", onPendingChange() {}, ...props,
    }));
    const google = render(GoogleAction, { callbackError: "link_required" });
    assert.match(google, /class="primary">Continue with Google<\/button>/);
    assert.doesNotMatch(google, /your existing account/);
    assert.match(render(CompanySsoAction, { name: "Team & Co" }), /class="primary">Continue with Team &amp; Co<\/button>/);
    assert.match(render(CompanySsoAction), /Continue with company SSO/);
    assert.match(render(GoogleAction, { intent: "link" }), /Connect Google/);
    assert.match(render(CompanySsoAction, { intent: "link" }), /Connect company account/);

    const { ProviderJoinCard } = await server.ssrLoadModule("/src/provider-join.tsx");
    const identity = { workspaceName: "Studio", name: "Alex Rivera",
      email: "alex@example.test", providerName: "Team & Co", confirmationId: "private-id", provider: "company" };
    const summary = render(ProviderJoinCard, { identity });
    assert.match(summary, /Join <bdi>Studio<\/bdi>\?/);
    assert.match(summary, /creates a workspace account for .*Alex Rivera.*alex@example.test.*Team &amp; Co/);
    assert.doesNotMatch(summary, /private-id/);
    assert.match(summary, /class="primary">Join workspace/);
    assert.match(summary, /Back to sign in/);
    assert.match(render(ProviderJoinCard, { identity, challengeSiteKey: "fixture" }), /disabled="">Join workspace/);
    assert.doesNotMatch(render(ProviderJoinCard, { identity, failed: true }), /Join workspace|alex@example.test/);
  } finally {
    await server.close();
  }
});
