// The bound on capability audit lines (CAPT-07, D-32-10): a bucket of 60 with a refill of one per second, over an injected
// millisecond clock. No timers. The count is kept in thousandths of a line, so the refill is exact integer arithmetic and a
// clock that stands still or moves back never adds credit.

const CAPACITY_LINES = 60;
const MILLI = 1000;
const CAPACITY = CAPACITY_LINES * MILLI;

interface BucketState {
  credit: number;
  last: number;
}

function takeFrom(state: BucketState, nowMs: () => number): boolean {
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
}

// The credit a bucket holds at `now`, without mutating it.
function creditAt(state: BucketState, now: number): number {
  return now > state.last ? Math.min(CAPACITY, state.credit + (now - state.last)) : state.credit;
}

// One bucket per key, each with the bound above, so spending one key's credit leaves every other key's untouched.
// The key space is bounded here as well as by the caller's lifecycle: past MAX_KEYED_BUCKETS the least recently
// used bucket is evicted, and forgetPrefix drops a dead session's buckets at close, so session churn in a long-lived
// daemon cannot grow this map without bound. An evicted bucket that cannot take (credit below one line) is kept as a
// tombstone with its spent state, so flooding distinct keys cannot refill a spent bucket by having it evicted: its
// next take resumes from the tombstone credit, refilled only by elapsed time. A bucket that can still take is simply
// forgotten, as before. Tombstones are dropped by forget/forgetPrefix with their bucket.
const MAX_KEYED_BUCKETS = 1024;
// Tombstones are bounded too: past this many the oldest spent key is forgotten outright (its next take starts
// full), so flooding distinct spent keys cannot grow memory without bound.
const MAX_TOMBSTONES = 1024;

export function createKeyedLimiter(nowMs: () => number): {
  take(key: string): boolean;
  forget(key: string): void;
  forgetPrefix(prefix: string): void;
} {
  const buckets = new Map<string, BucketState>();
  const tombstones = new Map<string, BucketState>();
  const evictPastCap = (): void => {
    while (buckets.size > MAX_KEYED_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      const state = buckets.get(oldest);
      buckets.delete(oldest);
      if (state !== undefined && creditAt(state, nowMs()) < MILLI) {
        tombstones.delete(oldest);
        tombstones.set(oldest, state);
        while (tombstones.size > MAX_TOMBSTONES) {
          const oldestTombstone = tombstones.keys().next().value;
          if (oldestTombstone === undefined) break;
          tombstones.delete(oldestTombstone);
        }
      }
    }
  };
  return {
    take: (key) => {
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = tombstones.get(key) ?? { credit: CAPACITY, last: nowMs() };
        tombstones.delete(key);
        buckets.set(key, bucket);
        evictPastCap();
      } else {
        // Refresh recency: the eviction above always drops the least recently used bucket.
        buckets.delete(key);
        buckets.set(key, bucket);
      }
      return takeFrom(bucket, nowMs);
    },
    forget: (key) => {
      buckets.delete(key);
      tombstones.delete(key);
    },
    forgetPrefix: (prefix) => {
      for (const key of [...buckets.keys()]) {
        if (key.startsWith(prefix)) {
          buckets.delete(key);
        }
      }
      for (const key of [...tombstones.keys()]) {
        if (key.startsWith(prefix)) {
          tombstones.delete(key);
        }
      }
    },
  };
}
