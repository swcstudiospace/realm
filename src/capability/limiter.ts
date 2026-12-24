// The bound on capability audit lines (CAPT-07, D-32-10): a bucket of 60 with a refill of one per second, over an injected
// millisecond clock. No timers. The count is kept in thousandths of a line, so the refill is exact integer arithmetic and a
// clock that stands still or moves back never adds credit.

const CAPACITY_LINES = 60;
const MILLI = 1000;
const CAPACITY = CAPACITY_LINES * MILLI;

interface Limiter {
  // Takes one line from the bucket. False when the bucket holds less than one.
  take(): boolean;
}

function createLimiter(nowMs: () => number): Limiter {
  const state = { credit: CAPACITY, last: nowMs() };
  return {
    take: () => {
      const now = nowMs();
      // One thousandth of a line per elapsed millisecond. A clock that moves back adds nothing and does not move `last`
      // back, so the same interval is never credited twice.
      if (now > state.last) {
        state.credit = Math.min(CAPACITY, state.credit + (now - state.last));
        state.last = now;
      }
      if (state.credit < MILLI) {
        return false;
      }
      state.credit -= MILLI;
      return true;
    },
  };
}

// One bucket per key, each with the bound above, so spending one key's credit leaves every other key's untouched.
// The key space is bounded here as well as by the caller's lifecycle: past MAX_KEYED_BUCKETS the least recently
// used bucket is evicted (its next take starts from a full bucket), and forgetPrefix drops a dead session's
// buckets at close, so session churn in a long-lived daemon cannot grow this map without bound.
const MAX_KEYED_BUCKETS = 1024;

export function createKeyedLimiter(nowMs: () => number): {
  take(key: string): boolean;
  forget(key: string): void;
  forgetPrefix(prefix: string): void;
} {
  const buckets = new Map<string, Limiter>();
  return {
    take: (key) => {
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = createLimiter(nowMs);
        buckets.set(key, bucket);
        if (buckets.size > MAX_KEYED_BUCKETS) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) {
            buckets.delete(oldest);
          }
        }
      } else {
        // Refresh recency: the eviction above always drops the least recently used bucket.
        buckets.delete(key);
        buckets.set(key, bucket);
      }
      return bucket.take();
    },
    forget: (key) => {
      buckets.delete(key);
    },
    forgetPrefix: (prefix) => {
      for (const key of [...buckets.keys()]) {
        if (key.startsWith(prefix)) {
          buckets.delete(key);
        }
      }
    },
  };
}
