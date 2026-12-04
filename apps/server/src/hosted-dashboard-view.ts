export const hostedDashboardPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Hosted services · Eldstad</title>
  <link rel="stylesheet" href="/dashboard.css">
  <script src="/dashboard.js" defer></script>
</head>
<body>
  <header class="masthead">
    <div class="shell masthead-inner">
      <a class="wordmark" href="/">Eldstad</a>
      <div id="account" class="account" hidden>
        <span id="account-email"></span>
        <button id="signout" class="secondary" type="button">Sign out</button>
      </div>
    </div>
  </header>
  <main class="shell">
    <nav id="operator-nav" class="view-nav" aria-label="Dash views" hidden>
      <a id="owner-nav-link" href="/">Your instances</a>
      <a id="operator-nav-link" href="/operator">Instances</a>
    </nav>
    <h1 id="page-heading">Hosted services</h1>
    <p id="feedback" class="notice" role="status" tabindex="-1" hidden></p>
    <p id="error" class="notice error" role="alert" hidden></p>
    <p id="loading" role="status">Loading dashboard…</p>
    <section id="authentication" class="panel auth-panel" aria-labelledby="auth-heading" hidden>
      <h2 id="auth-heading">Sign in</h2>
      <p id="auth-purpose" hidden>Sign in to connect your Eldstad instance.</p>
      <form id="auth-form" method="post">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" autocomplete="username" maxlength="254" required>
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" maxlength="128" required>
        <div id="invite-field" hidden>
          <label for="invite">Invite code</label>
          <input id="invite" name="inviteCode" type="password" autocomplete="off" maxlength="128">
        </div>
        <button id="auth-submit" class="primary" type="submit">Sign in</button>
      </form>
      <button id="auth-mode" class="text-button" type="button">Create an account with an invite</button>
    </section>
    <section id="claim-panel" class="panel claim-panel" aria-labelledby="claim-heading" hidden>
      <h2 id="claim-heading">Connect this instance?</h2>
      <p id="claim-origin" class="origin"></p>
      <p>Connecting lets you manage this instance's hosted services.</p>
      <div class="actions">
        <button id="claim-submit" class="primary" type="button">Connect instance</button>
        <button id="claim-cancel" class="secondary" type="button">Cancel</button>
      </div>
    </section>
    <section id="instances-panel" aria-labelledby="instances-heading" hidden>
      <div class="section-heading">
        <h2 id="instances-heading">Instances</h2>
        <button id="refresh" class="secondary" type="button">Refresh status</button>
      </div>
      <div id="instances" class="panel instances" aria-live="polite"></div>
    </section>
    <p id="operator-denied" hidden>
      This page requires Dash operator access. <a href="/">Go to your instances</a>.
    </p>
    <div id="operator-panel" hidden>
      <section aria-labelledby="pending-heading">
        <div class="section-heading">
          <h2 id="pending-heading">Pending approval</h2>
          <button id="operator-refresh" class="secondary" type="button">Refresh instances</button>
        </div>
        <div id="operator-pending" class="panel instances"></div>
      </section>
      <section aria-labelledby="connected-heading">
        <h2 id="connected-heading">Connected</h2>
        <div id="operator-connected" class="panel instances"></div>
      </section>
      <section aria-labelledby="audit-heading">
        <h2 id="audit-heading">Audit history</h2>
        <div id="operator-audit" class="panel instances"></div>
      </section>
    </div>
    <noscript><p>Enable JavaScript to manage your Eldstad instances.</p></noscript>
  </main>
</body>
</html>`;

export const hostedDashboardStyles = `
:root {
  color-scheme: light dark;
  --page: #faf8f6;
  --surface: #fffdfb;
  --line: #e7ddd6;
  --text: #29211f;
  --muted: #685a53;
  --accent: #a23c2b;
  --accent-fill: #a23c2b;
  --accent-text: #fffaf6;
  --hover: #f3ece7;
  --connected: #256249;
  --connected-bg: #e5f3ea;
  --pending: #805719;
  --pending-bg: #faefd9;
  --error: #982c24;
  font: 16px/1.5 system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #211b19;
    --surface: #2a2220;
    --line: #4a3b36;
    --text: #f5ebe5;
    --muted: #cec0b8;
    --accent: #ffb59f;
    --accent-fill: #ffb59f;
    --accent-text: #311a14;
    --hover: #322824;
    --connected: #b5e5ca;
    --connected-bg: #223b31;
    --pending: #f5d490;
    --pending-bg: #44351e;
    --error: #ffb3a7;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--page); color: var(--text); }
h1, h2, h3, p { margin: 0; }
h1 { margin-block-end: 1.5rem; font-size: clamp(2rem, 5vw, 2.85rem); line-height: 1.12; letter-spacing: -.05em; }
h2 { font-size: 1.3rem; line-height: 1.25; letter-spacing: -.025em; }
h3 { font-size: 1rem; line-height: 1.4; }
p { color: var(--muted); }
a { color: var(--accent); }
.shell { max-width: 62rem; margin-inline: auto; padding-inline: clamp(1.15rem, 5vw, 3rem); }
.masthead { background: var(--surface); border-block-end: 1px solid var(--line); }
.masthead-inner { min-height: 4.25rem; display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
.wordmark { color: var(--text); font-size: 1.2rem; font-weight: 800; letter-spacing: -.035em; text-decoration: none; }
.account { display: flex; align-items: center; justify-content: flex-end; gap: .75rem; min-width: 0; font-size: .88rem; color: var(--muted); }
#account-email { min-width: 0; overflow-wrap: anywhere; }
.account button { white-space: nowrap; flex-shrink: 0; }
main { padding-block-start: clamp(2rem, 7vw, 4.25rem); padding-block-end: 3rem; }
.panel { background: var(--surface); border: 1px solid var(--line); border-radius: .9rem; }
.auth-panel, .claim-panel { padding: clamp(1.2rem, 4vw, 1.75rem); }
.auth-panel { width: min(100%, 27rem); }
.auth-panel > p, .claim-panel > p { margin-top: .55rem; }
.claim-panel { margin-block-end: 1.75rem; }
.claim-panel .origin { color: var(--text); margin-top: .75rem; }
.origin { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: .9rem; overflow-wrap: anywhere; }
form { display: grid; gap: .5rem; margin-block: 1.25rem .75rem; }
label { color: var(--text); font-size: .9rem; font-weight: 650; }
form > label:not(:first-child), #invite-field { margin-top: .3rem; }
#invite-field { display: grid; gap: .5rem; }
input { width: 100%; min-width: 0; padding: .65rem .75rem; border: 1px solid var(--line); border-radius: .5rem; font: inherit; background: var(--page); color: var(--text); }
form .primary { margin-block-start: .55rem; }
button { padding: .55rem .85rem; border: 1px solid transparent; border-radius: .5rem; font: inherit; font-size: .88rem; font-weight: 680; cursor: pointer; }
.primary { background: var(--accent-fill); color: var(--accent-text); }
.primary:hover { filter: brightness(.9); }
.secondary { background: var(--surface); border-color: var(--line); color: var(--text); }
.secondary:hover { background: var(--hover); }
.text-button { color: var(--accent); background: transparent; padding-inline: 0; }
.text-button:hover { text-decoration: underline; }
button:disabled, input:disabled { opacity: .63; cursor: wait; }
:is(a, button, input):focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.actions { display: flex; flex-wrap: wrap; gap: .6rem; margin-block-start: 1rem; }
.notice { margin-block-end: 1rem; border-inline-start: .2rem solid var(--accent); padding-inline-start: .65rem; }
.error { border-color: var(--error); color: var(--error); }
.view-nav { display: flex; flex-wrap: wrap; gap: .35rem 1rem; margin-block-end: 1rem; font-size: .9rem; }
.view-nav a { padding-block: .2rem; text-decoration: none; }
.view-nav a:hover, .view-nav a[aria-current="page"] { text-decoration: underline; text-underline-offset: .25em; }
.view-nav a[aria-current="page"] { color: var(--text); font-weight: 700; }
.section-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .6rem; }
.instances { margin-block-start: .85rem; }
.instance { padding: 1rem 1.15rem; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: .8rem 1.2rem; }
.instance + .instance { border-block-start: 1px solid var(--line); }
.instance h3 { margin-block-end: .3rem; }
#operator-panel { display: grid; gap: 1.75rem; }
.operator-origin { overflow-wrap: anywhere; }
.operator-meta { display: flex; flex-wrap: wrap; gap: .2rem 1rem; font-size: .875rem; overflow-wrap: anywhere; }
.audit-list { padding: 0; margin: 0; list-style: none; }
.audit-list li { padding: .8rem 1.15rem; }
.audit-list li + li { border-block-start: 1px solid var(--line); }
.audit-list h3 { margin-block-end: .2rem; }
.push { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem .6rem; margin-block-start: .65rem; font-size: .875rem; }
.status { color: var(--muted); font-weight: 640; }
.status.connected, .status.pending { padding: .12rem .45rem; border-radius: .3rem; }
.status.connected { background: var(--connected-bg); color: var(--connected); }
.status.pending { background: var(--pending-bg); color: var(--pending); }
.usage { color: var(--muted); }
.empty { padding: 1rem 1.15rem; }
@media (max-width: 28rem) {
  .instance { grid-template-columns: 1fr; }
  .instance > button { justify-self: start; }
}
`;

export const hostedDashboardScript = String.raw`
"use strict";
const element = (id) => document.getElementById(id);
const operatorPage = location.pathname === "/operator";
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
let claimCode = "";
let showingSignup = false;
let busy = false;
element(operatorPage ? "operator-nav-link" : "owner-nav-link").setAttribute("aria-current", "page");
if (operatorPage) {
  document.title = "Instances · Eldstad";
  element("page-heading").textContent = "Instances";
  element("auth-mode").hidden = true;
}
if (location.pathname === "/claim") {
  const fragment = location.hash.slice(1);
  if (/^[A-Za-z0-9_-]{43}$/.test(fragment)) claimCode = fragment;
  if (location.hash) history.replaceState(null, "", location.pathname);
}

async function request(path, data) {
  const options = { credentials: "same-origin", redirect: "error", cache: "no-store" };
  if (data !== undefined) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  let response;
  try {
    response = await fetch("/api/dash" + path, options);
  } catch {
    throw new Error("Could not reach the dashboard. Try again.");
  }
  if (response.status === 204) return;
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new Error(typeof body?.message === "string" ? body.message : "The request failed. Try again.");
  }
  return body;
}

function message(id, text) {
  const target = element(id);
  target.textContent = text;
  target.hidden = !text;
}

function tellInvalidClaim() {
  message("error", "This connection link is missing or has expired. Get a new link from your workspace settings.");
}

function setSignup(signup) {
  showingSignup = signup;
  element("auth-heading").textContent = signup ? "Create your account" : "Sign in";
  element("auth-submit").textContent = signup ? "Create account" : "Sign in";
  element("auth-mode").textContent = signup ? "Back to sign in" : "Create an account with an invite";
  element("invite-field").hidden = !signup;
  element("invite").required = signup;
  element("password").autocomplete = signup ? "new-password" : "current-password";
  element("password").minLength = signup ? 12 : 1;
  element("password").value = "";
  element("invite").value = "";
}

function showAuth() {
  message("auth-purpose", operatorPage ? "Sign in to review instance approvals."
    : claimCode ? "Sign in to connect your Eldstad instance." : "");
  element("authentication").hidden = false;
  element("account").hidden = true;
  element("account-email").textContent = "";
  element("instances-panel").hidden = true;
  element("instances").replaceChildren();
  element("claim-panel").hidden = true;
  element("operator-nav").hidden = true;
  element("operator-panel").hidden = true;
  element("operator-denied").hidden = true;
  clearOperatorLists();
}

function textNode(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderInstances(instances) {
  const list = element("instances");
  list.replaceChildren();
  if (instances.length === 0) {
    list.append(textNode("p", "To connect an instance, open Workspace settings → Notifications in Eldstad.", "empty"));
    return;
  }
  for (const instance of instances) {
    const row = document.createElement("article");
    row.className = "instance";
    const details = document.createElement("div");
    const origin = String(instance.origin);
    let name = origin;
    try { name = new URL(origin).host || origin; } catch {}
    details.append(textNode("h3", name), textNode("p", origin, "origin"));
    const push = document.createElement("p");
    push.className = "push";
    const status = instance.status === "connected" ? "connected"
      : instance.status === "pending" ? "pending" : "disconnected";
    const label = { connected: "Connected", pending: "Pending approval", disconnected: "Disconnected" }[status];
    push.append(textNode("span", "Native push"), textNode("span", label, "status " + status));
    if (status === "connected") {
      push.append(textNode("span", instance.usedThisMinute + " / " + instance.limitPerMinute
        + " delivery attempts this minute", "usage"));
    }
    details.append(push);
    row.append(details);
    if (status !== "disconnected") {
      const button = textNode("button", "Disconnect", "secondary");
      button.type = "button";
      button.setAttribute("aria-label", "Disconnect " + name);
      button.addEventListener("click", () => {
        if (busy || !window.confirm("Disconnect native push for everyone on " + origin + "?")) return;
        void run(button, async () => {
          await request("/instances/" + encodeURIComponent(instance.instanceId) + "/disconnect", {});
          await loadInstances();
          message("feedback", "Instance disconnected.");
        });
      });
      row.append(button);
    }
    list.append(row);
  }
}

async function loadInstances() {
  const { instances } = await request("/instances");
  renderInstances(instances);
}

function formattedTime(value) {
  const date = new Date(value);
  const time = textNode("time", dateFormat.format(date));
  time.dateTime = date.toISOString();
  return time;
}

function clearOperatorLists() {
  element("operator-pending").replaceChildren();
  element("operator-connected").replaceChildren();
  element("operator-audit").replaceChildren();
}

function renderOperatorInstances(instances, status) {
  const list = element("operator-" + status);
  list.replaceChildren();
  const pending = status === "pending";
  const action = pending ? "approve" : "revoke";
  const label = pending ? "Approve" : "Revoke";
  const visible = instances.filter((instance) => instance.status === status);
  if (visible.length === 0) {
    list.append(textNode("p", pending ? "No instances are waiting for approval." : "No connected instances.", "empty"));
  }
  for (const instance of visible) {
    const row = document.createElement("article");
    row.className = "instance";
    const details = document.createElement("div");
    const metadata = document.createElement("p");
    metadata.className = "operator-meta";
    const claimed = textNode("span", "Claimed ");
    claimed.append(formattedTime(instance.claimedAt));
    metadata.append(textNode("span", "Owner: " + instance.ownerEmail), claimed);
    details.append(textNode("h3", instance.origin, "operator-origin"), metadata);
    const button = textNode("button", label, pending ? "primary" : "secondary");
    button.type = "button";
    button.setAttribute("aria-label", label + " " + instance.origin);
    button.addEventListener("click", () => {
      if (busy || (!pending && !window.confirm("Revoke native push for everyone on " + instance.origin + "?"))) return;
      void run(button, async () => {
        const { user } = await request("/session");
        if (!showSession(user) || user.canOperate !== true) return;
        await request("/operator/instances/" + encodeURIComponent(instance.instanceId) + "/" + action, {});
        message("feedback", pending ? "Instance approved." : "Instance access revoked.");
        await loadOperator();
        element("feedback").focus();
      });
    });
    row.append(details, button);
    list.append(row);
  }
}

function renderOperatorAudit(audit) {
  const panel = element("operator-audit");
  panel.replaceChildren();
  if (audit.length === 0) {
    panel.append(textNode("p", "No operator actions recorded yet.", "empty"));
    return;
  }
  const list = document.createElement("ol");
  list.className = "audit-list";
  for (const entry of audit) {
    const row = document.createElement("li");
    const metadata = document.createElement("p");
    metadata.className = "operator-meta";
    metadata.append(textNode("span", entry.actorEmail), formattedTime(entry.occurredAt));
    const action = entry.action === "approve" ? "Approved " : "Revoked ";
    row.append(textNode("h3", action + entry.origin, "operator-origin"), metadata);
    list.append(row);
  }
  panel.append(list);
}

async function loadOperator() {
  const { instances, audit } = await request("/operator/instances");
  renderOperatorInstances(instances, "pending");
  renderOperatorInstances(instances, "connected");
  renderOperatorAudit(audit);
}

async function showClaim() {
  if (!claimCode) {
    if (location.pathname === "/claim") tellInvalidClaim();
    return;
  }
  try {
    const preview = await request("/claim/preview", { code: claimCode });
    element("claim-origin").textContent = preview.origin;
    element("claim-panel").hidden = false;
    element("claim-heading").tabIndex = -1;
    element("claim-heading").focus();
  } catch (error) {
    message("error", error.message);
  }
}

function showSession(user) {
  if (!user) {
    showAuth();
    return false;
  }
  element("authentication").hidden = true;
  element("account").hidden = false;
  element("account-email").textContent = user.email;
  const canOperate = user.canOperate === true;
  element("operator-nav").hidden = !canOperate;
  element("instances-panel").hidden = operatorPage;
  element("operator-panel").hidden = !operatorPage || !canOperate;
  element("operator-denied").hidden = !operatorPage || canOperate;
  if (!canOperate) clearOperatorLists();
  return true;
}

async function refreshSession() {
  const { user } = await request("/session");
  if (!showSession(user)) return false;
  if (operatorPage) {
    if (user.canOperate === true) await loadOperator();
    return true;
  }
  await loadInstances();
  await showClaim();
  return true;
}

function clearClaim() {
  claimCode = "";
  element("claim-panel").hidden = true;
  if (location.pathname === "/claim") history.replaceState(null, "", "/");
}

async function run(button, action) {
  if (busy) return;
  busy = true;
  button.disabled = true;
  message("error", "");
  message("feedback", "");
  try { await action(); } catch (error) { message("error", error.message); }
  finally {
    button.disabled = false;
    busy = false;
  }
}

element("auth-mode").addEventListener("click", () => {
  if (busy) return;
  setSignup(!showingSignup);
  element("email").focus();
  message("error", "");
  message("feedback", "");
});

element("auth-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
  const { email, password, inviteCode } = Object.fromEntries(new FormData(event.currentTarget));
  void run(element("auth-submit"), async () => {
    const signup = showingSignup;
    await request(signup ? "/signup" : "/signin", signup ? { email, password, inviteCode } : { email, password });
    setSignup(false);
    const signedIn = await refreshSession();
    if (signup && !signedIn) message("feedback", "Your account is ready. Sign in to continue.");
  });
});

element("signout").addEventListener("click", () => {
  void run(element("signout"), async () => {
    await request("/signout", {});
    clearClaim();
    setSignup(false);
    showAuth();
    element("email").focus();
  });
});

element("refresh").addEventListener("click", () => {
  void run(element("refresh"), loadInstances);
});

element("operator-refresh").addEventListener("click", () => {
  void run(element("operator-refresh"), refreshSession);
});

element("claim-submit").addEventListener("click", () => {
  void run(element("claim-submit"), async () => {
    if (!claimCode) return;
    await request("/claim", { code: claimCode });
    clearClaim();
    await loadInstances();
    message("feedback", "Instance connected to your dashboard.");
  });
});

element("claim-cancel").addEventListener("click", () => {
  if (busy) return;
  clearClaim();
  const heading = element("instances-heading");
  heading.tabIndex = -1;
  heading.focus();
});

const initialRefresh = element(operatorPage ? "operator-refresh" : "refresh");
const signout = element("signout");
signout.disabled = true;
void run(initialRefresh, refreshSession).finally(() => {
  signout.disabled = false;
  element("loading").hidden = true;
});
`;
