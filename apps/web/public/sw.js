// Network requests stay with the browser so chat and authenticated assets are never cached by the worker.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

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
  const path = messagePath(payload?.url);
  if (!path) return;
  const direct = payload.kind === "direct";

  event.waitUntil(self.registration.showNotification("Eldstad", {
    body: direct ? "You have a new direct message." : "You were mentioned.",
    icon: "/icons/icon-192.png",
    tag: (direct ? "direct:" : "mention:") + path,
    data: { url: path },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = messagePath(event.notification.data?.url);
  if (!path) return;

  event.waitUntil((async () => {
    const destination = new URL(path, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const alreadyOpen = windows.find((client) => client.url === destination);
    if (alreadyOpen) {
      try {
        if (await alreadyOpen.focus()) return;
      } catch {
        // The user may have closed the window while handling the notification.
      }
    }
    await self.clients.openWindow(destination);
  })());
});
