// The burn-rate forecast of the disk budget (Realm 20, E15, FF-H-4): from the recent disk observations of a session, the
// time at which its footprint would reach diskMb if it kept growing at the rate the observations show. Pure: no clock, no
// file. The gate feeds it and reports a forecast that falls inside the horizon once per rise.

// One disk observation: when it was taken (a monotonic millisecond reading) and the bytes it saw.
export interface UsageSample {
  readonly atMs: number;
  readonly bytes: number;
}

// The observations older than this are not part of the trend.
export const FORECAST_WINDOW_MS = 10 * 60_000;
// A forecast is reported when the limit would be reached within this long.
export const FORECAST_HORIZON_MS = 15 * 60_000;
// The least span between the first and last observation a trend is read from: two close readings say nothing about a rate.
const FORECAST_MIN_SPAN_MS = 30_000;

// What the forecast says: the growth rate and the time left to the limit at that rate.
export interface DiskForecast {
  readonly bytesPerMinute: number;
  readonly exhaustsInMs: number;
}

// The forecast over the samples inside the window ending at nowMs, or undefined when there is none to make: too few or too
// close observations, a footprint that is not growing, one already at or over the limit (that is a breach, not a forecast), or
// a limit further off than the horizon.
export function forecastExhaustion(samples: readonly UsageSample[], limitBytes: number, nowMs: number): DiskForecast | undefined {
  const inWindow = samples.filter((sample) => nowMs - sample.atMs <= FORECAST_WINDOW_MS);
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  if (first === undefined || last === undefined || last.atMs - first.atMs < FORECAST_MIN_SPAN_MS) {
    return undefined;
  }
  const bytesPerMs = (last.bytes - first.bytes) / (last.atMs - first.atMs);
  const remaining = limitBytes - last.bytes;
  if (bytesPerMs <= 0 || remaining <= 0) {
    return undefined;
  }
  const exhaustsInMs = remaining / bytesPerMs;
  return exhaustsInMs <= FORECAST_HORIZON_MS ? { bytesPerMinute: bytesPerMs * 60_000, exhaustsInMs } : undefined;
}
