// The bound on capability audit lines (CAPT-07, D-32-10): a bucket of 60 with a refill of one per second, over an injected
// millisecond clock. No timers. The count is kept in thousandths of a line, so the refill is exact integer arithmetic and a
// clock that stands still or moves back never adds credit.

const CAPACITY_LINES = 60;
const MILLI = 1000;
const CAPACITY = CAPACITY_LINES * MILLI;

interface Limiter {
  // Takes one line from the bucket. False when the bucket holds less than one.
  take(): boolean;
  // True once the bucket has refilled: it then answers exactly as a new one would, so dropping it loses nothing.
  refilled(): boolean;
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
    refilled: () => {
      const now = nowMs();
      return now >= state.last && state.credit + (now - state.last) >= CAPACITY;
    },
  };
}

// One bucket per key, each with the bound above, so spending one key's credit leaves every other key's untouched.
// A new key first drops every bucket that has refilled, so the map holds only keys that spent a line in the last minute.
export function createKeyedLimiter(nowMs: () => number): { take(key: string): boolean } {
  const buckets = new Map<string, Limiter>();
  return {
    take: (key) => {
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        for (const [other, held] of buckets) {
          if (held.refilled()) {
            buckets.delete(other);
          }
        }
        bucket = createLimiter(nowMs);
        buckets.set(key, bucket);
      }
      return bucket.take();
    },
  };
}
