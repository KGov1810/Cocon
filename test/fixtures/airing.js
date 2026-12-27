import { AiringTimer } from "../../src/airing.js";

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
    async deleteAlarm() {
      this.alarmAt = null;
      onAlarm(null);
    },
  };
}

export const airingBinding = (timer) => ({ getByName: () => timer });

export const idleAiring = () => airingBinding(new AiringTimer(memoryStorage(), { restart: async () => [] }));
