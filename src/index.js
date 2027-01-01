import { DurableObject } from "cloudflare:workers";

import { AiringTimer, restartRooms, stopRooms } from "./airing.js";
import { createAtlanticClient } from "./atlantic.js";
import { parseAccessKeys } from "./auth.js";
import { readKnownState } from "./commands.js";
import { EconomyTimer, sendEconomy } from "./economy.js";
import { Notifier } from "./push.js";
import worker, { defaultSleep as sleep } from "./worker.js";

export default worker;

export class Airing extends DurableObject {
  notifier = new Notifier(this.ctx.storage, {
    names: () => parseAccessKeys(this.env.ACCESS_KEYS).map(({ name }) => name),
  });

  timer = new AiringTimer(this.ctx.storage, {
    notify: (message) => this.notifier.send(message),
    stop: (rooms, stillWaiting) =>
      stopRooms(createAtlanticClient(this.env), this.env, rooms, { now: Date.now, sleep, stillWaiting }),
    restart: (rooms) => restartRooms(createAtlanticClient(this.env), this.env, rooms, { now: Date.now, sleep }),
  });

  economy = new EconomyTimer(this.ctx.storage, {
    readHome: () => readKnownState(createAtlanticClient(this.env), this.env, Date.now),
    send: (roomId, on) => sendEconomy(createAtlanticClient(this.env), this.env, roomId, on, { now: Date.now, sleep }),
  });

  read() {
    return this.timer.read();
  }

  begin(airing) {
    return this.timer.begin(airing);
  }

  confirmStopped(roomIds) {
    return this.timer.confirmStopped(roomIds);
  }

  release(roomIds) {
    return this.timer.release(roomIds);
  }

  follow(roomId, program) {
    return this.timer.follow(roomId, program);
  }

  finish(restartedIds) {
    return this.timer.finish(restartedIds);
  }

  async alarm() {
    await this.timer.alarm();
    await this.economy.alarm();
  }

  readEconomy() {
    return this.economy.read();
  }

  saveEconomy(roomId, change) {
    return this.economy.save(roomId, change);
  }

  pushKey() {
    return this.notifier.publicKey();
  }

  subscribe(device) {
    return this.notifier.add(device);
  }

  unsubscribe(endpoint) {
    return this.notifier.remove(endpoint);
  }
}
