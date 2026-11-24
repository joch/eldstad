// Network requests stay with the browser so chat and authenticated assets are never cached by the worker.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function mentionPath(value) {
  return typeof value === "string" && /^\/messages\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

self.addEventListener("push", (event) => {
  let path;
  try {
    path = mentionPath(event.data?.json()?.url);
  } catch {
    return;
  }
  if (!path) return;

  event.waitUntil(self.registration.showNotification("Eldstad", {
    body: "You were mentioned.",
    icon: "/icons/icon-192.png",
    tag: "mention:" + path,
    data: { url: path },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = mentionPath(event.notification.data?.url);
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
