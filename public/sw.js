self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("push", (event) => {
  const { title, body } = event.notification ?? event.data.json().notification;
  event.waitUntil(self.registration.showNotification(title, { body, lang: "fr", icon: "/assets/icons/icon-192.png" }));
});

async function openApp() {
  const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return open ? open.focus() : self.clients.openWindow("/");
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openApp());
});
