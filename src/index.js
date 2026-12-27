import { DurableObject } from "cloudflare:workers";

import { AiringTimer, restartRooms } from "./airing.js";
import { createAtlanticClient } from "./atlantic.js";
import worker, { defaultSleep as sleep } from "./worker.js";

export default worker;

export class Airing extends DurableObject {
  timer = new AiringTimer(this.ctx.storage, {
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
}
