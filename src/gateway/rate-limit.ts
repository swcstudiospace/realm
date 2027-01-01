// Per-bot rate limiting for the public MCP gateway (FAB-17): one token bucket per bot over an injected
// millisecond clock, with no timers. A clock that stands still or moves back refills nothing and does not move
// the bucket's baseline, so the same interval is never credited twice.

import type { GatewayRateLimit } from "./config.js";

interface Bucket {
  tokens: number;
  lastMs: number;
}

interface BotRateLimiter {
  // Takes one request from the bot's bucket. False when the bucket holds less than one request.
  take(botId: string, quota: GatewayRateLimit): boolean;
}

export function createBotRateLimiter(nowMs: () => number): BotRateLimiter {
  const buckets = new Map<string, Bucket>();
  return {
    take: (botId, quota) => {
      const now = nowMs();
      let bucket = buckets.get(botId);
      if (bucket === undefined) {
        bucket = { tokens: quota.capacity, lastMs: now };
        buckets.set(botId, bucket);
      }
      if (now > bucket.lastMs) {
        const elapsed = now - bucket.lastMs;
        bucket.tokens = Math.min(quota.capacity, bucket.tokens + (elapsed * quota.refillPerSecond) / 1000);
        bucket.lastMs = now;
      }
      if (bucket.tokens < 1) {
        return false;
      }
      bucket.tokens -= 1;
      return true;
    },
  };
}
