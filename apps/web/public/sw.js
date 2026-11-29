// Network requests stay with the browser so chat and authenticated assets are never cached by the worker.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

const moderationPath = "/?settings=moderation";

function messagePath(value) {
  return typeof value === "string" && /^\/messages\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return;
  }
  const moderation = payload?.kind === "moderation";
  const path = moderation ? (payload.url === moderationPath ? moderationPath : undefined) : messagePath(payload?.url);
  if (!path) return;
  const body = moderation ? "A new moderation report is ready for review."
    : payload.kind === "direct" ? "You have a new direct message."
    : payload.kind === "thread" ? "New reply in a thread you follow."
    : payload.kind === "channel" ? "You have a new channel message."
    : "You were mentioned.";

  event.waitUntil(self.registration.showNotification("Eldstad", {
    body,
    icon: "/icons/icon-192.png",
    tag: moderation ? "moderation-queue" : "message:" + path,
    navigate: new URL(path, self.location.origin).href,
    data: { url: path },
  }));
});

function isChatWindow(client) {
  const url = new URL(client.url);
  return url.origin === self.location.origin
    && /^\/(?:(?:activity|dms|saved|personal-agent)\/?|(?:channels|messages|threads|handoffs|shared)\/.*)?$/.test(url.pathname);
}

async function routeInPage(client, path) {
  const { port1, port2 } = new MessageChannel();
  let timeout;
  try {
    return await new Promise((resolve) => {
      timeout = setTimeout(() => resolve(false), 750);
      port1.onmessage = ({ data }) => resolve(data === true);
      const type = path === moderationPath ? "open-notification-moderation" : "open-notification-message";
      client.postMessage({ type, path }, [port2]);
    });
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    port1.close();
    port2.close();
  }
}

async function openInChatWindow(client, path, destination) {
  try {
    const focus = client.focus().catch(() => null);
    // A running Eldstad page can route without losing drafts. Fall back for older pages.
    const routed = await routeInPage(client, path);
    await focus;
    return routed || Boolean(await client.navigate(destination));
  } catch {
    return false;
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url;
  const path = url === moderationPath ? moderationPath : messagePath(url);
  if (!path) return;

  event.waitUntil((async () => {
    const destination = new URL(path, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const alreadyOpen = windows.find(isChatWindow);
    if (alreadyOpen && await openInChatWindow(alreadyOpen, path, destination)) return;
    const opened = await self.clients.openWindow(destination);
    if (opened && opened.url !== destination && isChatWindow(opened)) await openInChatWindow(opened, path, destination);
  })());
});
