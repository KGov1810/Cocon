import { el } from "./api.js";
import { MODE_LABEL, describeAiring, isRunning } from "./logic.js";
import { sheetHead } from "./ui.js";

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const DURATIONS_MIN = [10, 15, 20];

export function airingText(airing) {
  return describeAiring(airing, Date.now(), TIME_ZONE);
}

const roomList = (lines) => el("ul", { class: "airing__rooms" }, lines.map((line) => el("li", {}, line)));

const restartLine = (room, mode) =>
  `${room.name} : se rallumera en ${MODE_LABEL[mode].toLowerCase()}${room.program?.active ? ", avec son programme" : ""}`;

const primary = (label, disabled, onclick) => el("button", { class: "button button--primary", type: "button", disabled, onclick }, label);

export function airingView(airing, rooms, { busy, onStart, onRestart, onClose }) {
  const head = sheetHead("airing-title", "Aérer", onClose);
  const help = (text) => el("p", { class: "group__help" }, text);

  if (airing) {
    const paused = airing.rooms.map((plan) => [rooms.find((room) => room.id === plan.id), plan.mode]).filter(([room]) => room);
    return {
      head,
      body: [
        el("p", { class: airing.late ? "warning" : "notice" }, airingText(airing)),
        airing.late ? help("Atlantic n'a pas encore confirmé le rallumage. Cocon réessaie tout seul, pendant 2 heures.") : null,
        roomList(paused.map(([room, mode]) => restartLine(room, mode))),
        primary("Rallumer maintenant", busy, onRestart),
      ],
    };
  }

  const running = rooms.filter(isRunning);
  return {
    head,
    body: [
      help("Toute la maison s'arrête le temps d'ouvrir les fenêtres, puis se rallume toute seule, même téléphone fermé."),
      running.length
        ? roomList(rooms.map((room) => (isRunning(room) ? restartLine(room, room.mode) : `${room.name} : restera à l'arrêt`)))
        : el("p", { class: "notice" }, "Toutes les pièces sont déjà à l'arrêt."),
      el(
        "div",
        { class: "chips chips--grid" },
        DURATIONS_MIN.map((minutes) => primary(`${minutes} min`, busy || !running.length, () => onStart(minutes))),
      ),
    ],
  };
}
