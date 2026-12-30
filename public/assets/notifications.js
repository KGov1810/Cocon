import { api, el } from "./api.js";
import { option } from "./ui.js";

const PATH = "/api/notifications";
const LABEL = "Me prévenir avant le rallumage";
const HELP = {
  unsupported: "Ouvrez Cocon depuis son icône sur l'écran d'accueil pour recevoir des notifications (iOS 16.4 ou plus récent).",
  denied: "Notifications refusées. Autorisez Cocon dans Réglages › Notifications, puis rouvrez ce menu.",
};
const DEFAULT_HELP = "2 min avant la fin d'une aération, et si une pièce ne se rallume pas. Sur ce téléphone seulement.";

const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function currentSubscription() {
  if (!supported) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

export async function syncNotifications() {
  const subscription = await currentSubscription();
  if (subscription) await api("POST", PATH, subscription);
  return subscription;
}

export async function forgetPhone() {
  const subscription = await currentSubscription();
  if (!subscription) return;
  await api("DELETE", PATH, { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}

async function subscribe({ manager, publicKey }) {
  const subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  try {
    await api("POST", PATH, subscription);
  } catch (err) {
    await subscription.unsubscribe();
    throw err;
  }
}

async function prepare() {
  await navigator.serviceWorker.register("/sw.js");
  const [registration, { publicKey }] = await Promise.all([navigator.serviceWorker.ready, api("GET", PATH)]);
  return { manager: registration.pushManager, publicKey };
}

export function createNotificationSetting(container) {
  let push = null;

  function show(phase, error = null) {
    const usable = phase === "on" || phase === "off";
    container.replaceChildren(
      option(LABEL, HELP[phase] ?? DEFAULT_HELP, phase === "on" || phase === "stopping", !usable, phase === "on" ? turnOff : turnOn),
      el("p", { class: "sheet__status", "data-kind": "error", role: "alert", hidden: !error }, error),
    );
  }

  const settle = (phase, error) => show(Notification.permission === "denied" ? "denied" : phase, error);

  async function turnOn() {
    const subscribing = subscribe(push);
    show("starting");
    try {
      await subscribing;
      settle("on");
    } catch (err) {
      settle("off", err.name === "NotAllowedError" ? null : err.message);
    }
  }

  async function turnOff() {
    show("stopping");
    try {
      await forgetPhone();
      settle("off");
    } catch (err) {
      settle("on", err.message);
    }
  }

  return async function load() {
    if (!supported) return show("unsupported");
    show("loading");
    try {
      push = await prepare();
      settle((await syncNotifications()) ? "on" : "off");
    } catch (err) {
      show("loading", err.message);
    }
  };
}
