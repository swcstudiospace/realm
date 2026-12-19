// The burn-rate forecast of the disk budget (E15, FF-H-4): pure arithmetic over a series of observations.

import { test } from "node:test";
import assert from "node:assert/strict";
import { FORECAST_HORIZON_MS, FORECAST_WINDOW_MS, forecastExhaustion } from "../../src/budgets/forecast.js";

const MIB = 1024 * 1024;

void test("steady growth projects the time to the limit and the rate per minute", () => {
  const forecast = forecastExhaustion(
    [
      { atMs: 0, bytes: 10 * MIB },
      { atMs: 60_000, bytes: 40 * MIB },
    ],
    100 * MIB,
    60_000,
  );
  assert.ok(forecast !== undefined);
  assert.ok(Math.abs(forecast.bytesPerMinute - 30 * MIB) < 1);
  assert.ok(Math.abs(forecast.exhaustsInMs - 120_000) < 1);
});

void test("no forecast from one observation, two that are too close, a flat or falling footprint, or one already at the limit", () => {
  assert.equal(forecastExhaustion([{ atMs: 0, bytes: 10 * MIB }], 100 * MIB, 0), undefined);
  assert.equal(
    forecastExhaustion(
      [
        { atMs: 0, bytes: 10 * MIB },
        { atMs: 10_000, bytes: 90 * MIB },
      ],
      100 * MIB,
      10_000,
    ),
    undefined,
    "a span under 30 s is not a trend",
  );
  const flat = [
    { atMs: 0, bytes: 50 * MIB },
    { atMs: 60_000, bytes: 50 * MIB },
  ];
  assert.equal(forecastExhaustion(flat, 100 * MIB, 60_000), undefined);
  const falling = [
    { atMs: 0, bytes: 60 * MIB },
    { atMs: 60_000, bytes: 50 * MIB },
  ];
  assert.equal(forecastExhaustion(falling, 100 * MIB, 60_000), undefined);
  const over = [
    { atMs: 0, bytes: 90 * MIB },
    { atMs: 60_000, bytes: 100 * MIB },
  ];
  assert.equal(forecastExhaustion(over, 100 * MIB, 60_000), undefined, "already at the limit is a breach, not a forecast");
});

void test("a limit further than the horizon is not forecast, and observations older than the window are not the trend", () => {
  const slow = [
    { atMs: 0, bytes: 10 * MIB },
    { atMs: 60_000, bytes: 11 * MIB },
  ];
  // 1 MiB a minute: the limit of 100 MiB is 89 minutes off, past the 15 minute horizon.
  assert.ok(FORECAST_HORIZON_MS < 89 * 60_000);
  assert.equal(forecastExhaustion(slow, 100 * MIB, 60_000), undefined);

  const stale = [
    { atMs: 0, bytes: 10 * MIB },
    { atMs: 60_000, bytes: 90 * MIB },
  ];
  assert.equal(forecastExhaustion(stale, 100 * MIB, 60_000 + FORECAST_WINDOW_MS + 1), undefined, "both observations are outside the window");
});
