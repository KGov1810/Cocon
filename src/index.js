import { DurableObject } from "cloudflare:workers";

import { AiringTimer, restartRooms } from "./airing.js";
import { createAtlanticClient } from "./atlantic.js";
import { parseAccessKeys } from "./auth.js";
import { Notifier } from "./push.js";
import worker, { defaultSleep as sleep } from "./worker.js";

export default worker;

export class Airing extends DurableObject {
  notifier = new Notifier(this.ctx.storage, {
    names: () => parseAccessKeys(this.env.ACCESS_KEYS).map(({ name }) => name),
  });

  timer = new AiringTimer(this.ctx.storage, {
    notify: (message) => this.notifier.send(message),
    restart: (rooms) => restartRooms(createAtlanticClient(this.env), this.env, rooms, { now: Date.now, sleep }),
  });

  read() {
    return this.timer.read();
  }

  begin(airing) {
    return this.timer.begin(airing);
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

  alarm() {
    return this.timer.alarm();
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
