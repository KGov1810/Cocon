import { AiringTimer } from "../../src/airing.js";
import { EconomyTimer } from "../../src/economy.js";

export function memoryStorage(onAlarm = () => {}) {
  const values = new Map();
  return {
    alarmAt: null,
    async get(key) {
      return structuredClone(values.get(key));
    },
    async put(key, value) {
      values.set(key, structuredClone(value));
    },
    async delete(key) {
      return values.delete(key);
    },
    async setAlarm(at) {
      this.alarmAt = at;
      onAlarm(at);
    },
    async getAlarm() {
      return this.alarmAt;
    },
    async deleteAlarm() {
      this.alarmAt = null;
      onAlarm(null);
    },
  };
}

const idleEconomy = () => new EconomyTimer(memoryStorage(), { readHome: async () => ({ rooms: [], absence: {} }), send: async () => true });

export function airingBinding(timer, { notifier, economy = idleEconomy() } = {}) {
  if (notifier) {
    timer.pushKey = () => notifier.publicKey();
    timer.subscribe = (device) => notifier.add(device);
    timer.unsubscribe = (endpoint) => notifier.remove(endpoint);
  }
  const economyObject = {
    readEconomy: () => economy.read(),
    saveEconomy: (roomId, change) => economy.save(roomId, change),
  };
  return { getByName: (name) => (name === "economy" ? economyObject : timer) };
}

export const idleTimer = () => new AiringTimer(memoryStorage(), { stop: async () => [], restart: async () => [], notify: async () => {} });

export const idleAiring = () => airingBinding(idleTimer());
