import type { Redis } from "ioredis";
import type { RedisLike } from "./types.js";

/** `DEL` only while the key still holds the caller's value. */
const RELEASE_IF_OWNER = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/** Narrow view of ioredis: just the commands OAuth uses. */
export type RedisClient = Pick<Redis, "set" | "getdel" | "eval">;

export function redisLike(client: RedisClient): RedisLike {
  return {
    async incrementWindow(key,ttlMs) {
      const count = await client.eval(`local n = redis.call("INCR", KEYS[1])
        if n == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
        return n`, 1, key, ttlMs);
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) throw new Error("Counter unavailable");
      return count;
    },
    async setPx(key, value, ttlMs, onlyIfAbsent) {
      const reply = onlyIfAbsent ? await client.set(key, value, "PX", ttlMs, "NX") : await client.set(key, value, "PX", ttlMs);
      return reply === "OK";
    },
    getDel: (key) => client.getdel(key),
    async delIfEquals(key, value) {
      return Number(await client.eval(RELEASE_IF_OWNER, 1, key, value)) === 1;
    },
  };
}
