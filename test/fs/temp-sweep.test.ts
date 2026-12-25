import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ORPHAN_TEMP_MIN_AGE_MS,
  sweepOrphanTempFiles,
  type TempSweepAuditEntry,
  type TempSweepOptions,
} from "../../src/fs/temp-sweep.js";

const HEX = "0123456789abcdef";
const OLD_MS = 10 * ORPHAN_TEMP_MIN_AGE_MS;

function uid(): number {
  const value = process.getuid?.();
  if (value === undefined) {
    throw new Error("process.getuid is required: the sweep tests run on Linux");
  }
  return value;
}

// A real directory tree in a temporary directory; nothing is mocked.
function setup(t: TestContext): { base: string; root: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const root = join(base, "root");
  mkdirSync(root);
  return { base, root };
}

// Writes a file and sets its mtime ageMs in the past.
function plant(path: string, ageMs: number, content = "orphan"): void {
  writeFileSync(path, content);
  const when = (Date.now() - ageMs) / 1000;
  utimesSync(path, when, when);
}

function sweepOptions(audit: TempSweepAuditEntry[], overrides: Partial<TempSweepOptions> = {}): TempSweepOptions {
  return {
    now: Date.now(),
    minAgeMs: ORPHAN_TEMP_MIN_AGE_MS,
    ownerUid: uid(),
    audit: (entry) => {
      audit.push(entry);
    },
    ...overrides,
  };
}

void test("the sweep removes an aged exact-pattern file and audits it before the unlink (CRASH-01)", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS, "twelve bytes");
  const audit: TempSweepAuditEntry[] = [];
  let existedAtAudit: boolean | undefined;
  const result = sweepOrphanTempFiles([root], {
    ...sweepOptions(audit),
    audit: (entry) => {
      existedAtAudit = existsSync(orphan);
      audit.push(entry);
    },
  });
  assert.equal(existsSync(orphan), false);
  assert.equal(existedAtAudit, true, "the audit line is written while the file still exists");
  assert.deepEqual(result.removed.map(({ path, bytes }) => ({ path, bytes })), [{ path: orphan, bytes: 12 }]);
  assert.equal(typeof result.removed[0]?.dev, "number");
  assert.equal(typeof result.removed[0]?.ino, "number");
  assert.deepEqual(audit.map(({ tool, outcome, path, bytes }) => ({ tool, outcome, path, bytes })), [{ tool: "temp-sweep", outcome: "ok", path: orphan, bytes: 12 }]);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.unfinishedRoots, []);
});

void test("the sweep removes an aged orphan in a nested directory and in a second root (CRASH-01)", (t) => {
  const { base, root } = setup(t);
  const nested = join(root, "a", "b");
  mkdirSync(nested, { recursive: true });
  const second = join(base, "second");
  mkdirSync(second);
  const one = join(nested, `.deep.realm-tmp-${HEX}`);
  const two = join(second, `.other.realm-tmp-${HEX}`);
  plant(one, OLD_MS);
  plant(two, OLD_MS);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root, second], sweepOptions(audit));
  assert.equal(existsSync(one), false);
  assert.equal(existsSync(two), false);
  assert.deepEqual(result.removed.map((entry) => entry.path).sort(), [one, two].sort());
  assert.equal(audit.length, 2);
});

void test("the sweep keeps a file younger than the age bound (CRASH-01)", (t) => {
  const { root } = setup(t);
  const young = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(young, ORPHAN_TEMP_MIN_AGE_MS / 2);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit));
  assert.equal(existsSync(young), true);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(audit, []);
});

void test("the sweep keeps every name that is not exactly the temp pattern (CRASH-01)", (t) => {
  const { root } = setup(t);
  const names = [
    ".hidden",
    `.x.realm-tmp-${HEX.slice(0, 15)}`,
    `.x.realm-tmp-${HEX}0`,
    `.x.realm-tmp-${HEX.toUpperCase()}`,
    `x.realm-tmp-${HEX}`,
    `.realm-tmp-${HEX}`,
    `.x.realm-tmp-${HEX}.bak`,
  ];
  for (const name of names) {
    plant(join(root, name), OLD_MS);
  }
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit));
  for (const name of names) {
    assert.equal(existsSync(join(root, name)), true, `${name} must be kept`);
  }
  assert.deepEqual(result.removed, []);
  assert.deepEqual(audit, []);
});

void test("the sweep keeps a matching file owned by another uid (CRASH-01)", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, { ownerUid: uid() + 1 }));
  assert.equal(existsSync(orphan), true);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(audit, []);
});

void test("the sweep does not follow a symlink named like a temp file (CRASH-01)", (t) => {
  const { base, root } = setup(t);
  const outside = join(base, "outside.txt");
  plant(outside, OLD_MS, "keep me");
  const link = join(root, `.link.realm-tmp-${HEX}`);
  symlinkSync(outside, link);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit));
  assert.equal(existsSync(outside), true);
  assert.equal(statSync(outside).size, "keep me".length);
  assert.equal(lstatSync(link).isSymbolicLink(), true, "the link itself was left in place");
  assert.deepEqual(result.removed, []);
  assert.deepEqual(audit, []);
});

void test("the sweep does not enter a symlinked directory (CRASH-01)", (t) => {
  const { base, root } = setup(t);
  const outsideDir = join(base, "outside");
  mkdirSync(outsideDir);
  const orphan = join(outsideDir, `.victim.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  symlinkSync(outsideDir, join(root, "link"));
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit));
  assert.equal(existsSync(orphan), true);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(audit, []);
});

// The Q0-015 policy. On a CI runner (CI set to anything but an empty, "0" or "false" value) a skip would pass without
// the cross-device sweep ever running, so the case fails with the reason. Elsewhere it skips and names the reason.
type UnavailableDecision =
  | { readonly outcome: "fail"; readonly message: string }
  | { readonly outcome: "skip"; readonly reason: string };

function unavailableDecision(reason: string, ci: string | undefined): UnavailableDecision {
  if (ci !== undefined && ci !== "" && ci !== "0" && ci !== "false") {
    return {
      outcome: "fail",
      message: `CI cannot exercise the cross-device sweep: ${reason}. Give the runner a second device at /dev/shm.`,
    };
  }
  return { outcome: "skip", reason };
}

function applyUnavailable(t: TestContext, reason: string): void {
  const decision = unavailableDecision(reason, process.env.CI);
  if (decision.outcome === "fail") {
    assert.fail(decision.message);
  } else {
    t.skip(decision.reason);
  }
}

// Whether a second device exists, from the device numbers of /dev/shm and /dev. A number that cannot be read means
// the path is absent, so there is no second device.
type SecondDevice = { readonly usable: true } | { readonly usable: false; readonly reason: string };

function secondDevice(shmDev: number | undefined, devDev: number | undefined): SecondDevice {
  if (shmDev === undefined || devDev === undefined || shmDev === devDev) {
    return {
      usable: false,
      reason: "/dev/shm is absent or shares /dev's device, so no second device is available without a mount",
    };
  }
  return { usable: true };
}

// The device number of path, or undefined when the path cannot be statted.
function deviceOf(path: string): number | undefined {
  try {
    return statSync(path).dev;
  } catch {
    return undefined;
  }
}

void test("Q0-015: on CI a missing second device fails the cross-device case with the reason", () => {
  for (const ci of ["true", "1"]) {
    assert.deepEqual(unavailableDecision("/dev/shm is not writable by this user", ci), {
      outcome: "fail",
      message:
        "CI cannot exercise the cross-device sweep: /dev/shm is not writable by this user. Give the runner a second device at /dev/shm.",
    });
  }
});

void test("Q0-015: off CI a missing second device skips the cross-device case and names the reason", () => {
  for (const ci of [undefined, "", "0", "false"]) {
    assert.deepEqual(unavailableDecision("R", ci), { outcome: "skip", reason: "R" }, `CI=${String(ci)}`);
  }
});

void test("Q0-015: the cross-device case runs only when /dev/shm is a second device", () => {
  assert.deepEqual(secondDevice(2, 1), { usable: true });
  assert.equal(secondDevice(1, 1).usable, false);
  assert.equal(secondDevice(undefined, 1).usable, false);
  assert.equal(secondDevice(2, undefined).usable, false);
});

void test("the sweep does not enter a directory on another device (CRASH-01)", (t) => {
  // /dev is a devtmpfs and /dev/shm a separate tmpfs on a Linux host, so /dev/shm is a directory
  // below the root /dev that lies on another device. Without that layout the case is skipped.
  const shm = "/dev/shm";
  const verdict = secondDevice(deviceOf(shm), deviceOf("/dev"));
  if (!verdict.usable) {
    applyUnavailable(t, verdict.reason);
    return;
  }
  const orphan = join(shm, `.realm-sweep-probe.realm-tmp-${HEX}`);
  try {
    plant(orphan, OLD_MS);
  } catch {
    applyUnavailable(t, "/dev/shm is not writable by this user");
    return;
  }
  t.after(() => {
    rmSync(orphan, { force: true });
  });
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles(["/dev"], sweepOptions(audit));
  assert.equal(existsSync(orphan), true, "the file on the other device must be kept");
  assert.equal(
    audit.some((entry) => entry.path === orphan),
    false,
  );
  assert.ok(result.skipped >= 1, "the other-device directory is counted as skipped");
  assert.ok(
    audit.some((entry) => entry.path === shm && entry.outcome === "PATH_ESCAPE"),
    "the other-device directory is audited as a refused path",
  );
});

void test("a failing audit callback keeps the file and counts it (D-1402)", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  const result = sweepOrphanTempFiles([root], {
    ...sweepOptions([]),
    audit: () => {
      throw new Error("audit append failed");
    },
  });
  assert.equal(existsSync(orphan), true);
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped, 0, "a refused removal line is a failure, not a skip");
  assert.equal(result.failed, 1, "the refused removal line is counted as a failure");
  assert.deepEqual(result.errors, ["AUDIT_WRITE_FAILED"], "the refused removal line carries its code");
});

void test("a refused exclusion audit line is counted with AUDIT_WRITE_FAILED", (t) => {
  const { base } = setup(t);
  const result = sweepOrphanTempFiles([join(base, "missing")], {
    ...sweepOptions([]),
    audit: () => {
      throw new Error("audit append failed");
    },
  });
  assert.equal(result.skipped, 1, "the root that does not bind is still skipped");
  assert.equal(result.failed, 1, "the refused exclusion line is counted as a failure");
  assert.deepEqual(result.errors, ["AUDIT_WRITE_FAILED"], "the refused exclusion line carries its code");
  assert.deepEqual(result.removed, []);
});

void test("a failed unlink appends a second CLEANUP_FAILED line (D-1402)", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS, "abc");
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], {
    ...sweepOptions(audit),
    audit: (entry) => {
      audit.push(entry);
      // The file disappears between the audit line and the unlink, so the unlink fails.
      rmSync(orphan, { force: true });
    },
  });
  assert.deepEqual(audit.map(({ tool, outcome, path, bytes }) => ({ tool, outcome, path, bytes })), [
    { tool: "temp-sweep", outcome: "ok", path: orphan, bytes: 3 },
    { tool: "temp-sweep", outcome: "CLEANUP_FAILED", path: orphan, bytes: 3 },
  ]);
  assert.deepEqual(result.removed, []);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.errors, ["CLEANUP_FAILED"], "the failed unlink carries its code");
});

void test("the sweep stops at maxEntries and reports truncated (D-1401)", (t) => {
  const { root } = setup(t);
  for (let index = 0; index < 5; index += 1) {
    plant(join(root, `.f${String(index)}.realm-tmp-${HEX}`), OLD_MS);
  }
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, { maxEntries: 2 }));
  assert.equal(result.truncated, true);
  assert.equal(result.removed.length, 2);
});

void test("a directory larger than maxEntries is read in bounded steps and most orphans stay (D-1401)", (t) => {
  const { root } = setup(t);
  const names: string[] = [];
  for (let index = 0; index < 200; index += 1) {
    const name = `.f${String(index)}.realm-tmp-${HEX}`;
    names.push(name);
    plant(join(root, name), OLD_MS);
  }
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, { maxEntries: 10 }));
  assert.equal(result.truncated, true);
  assert.ok(result.removed.length <= 10, `examined more than maxEntries: removed ${String(result.removed.length)}`);
  assert.ok(audit.length <= 10);
  const left = names.filter((name) => existsSync(join(root, name)));
  assert.ok(left.length >= 190, `entries beyond the cap must be untouched, ${String(left.length)} left`);
});

void test("an aged orphan whose target name holds a newline is removed; a newline in the suffix is kept (D-1401)", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.a\nb.txt.realm-tmp-${HEX}`);
  const nearMiss = join(root, `.a.txt.realm-tmp-${HEX}\n`);
  plant(orphan, OLD_MS);
  plant(nearMiss, OLD_MS);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit));
  assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(nearMiss), true);
  assert.deepEqual(result.removed.map((entry) => entry.path), [orphan]);
});

void test("the sweep stops when the wall budget is spent and reports truncated (D-1401)", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, { deadlineMs: 0 }));
  assert.equal(result.truncated, true);
  assert.deepEqual(result.unfinishedRoots, [root]);
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(orphan), true);
});

void test("the sweep never touches the audit progress record, whose name is not a temp name (CRASH-02)", (t) => {
  const { root } = setup(t);
  const record = join(root, ".reconciled.json");
  plant(record, OLD_MS, "{}");
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit));
  assert.equal(existsSync(record), true, "the record is kept");
  assert.equal(existsSync(orphan), false);
  assert.deepEqual(result.removed.map((entry) => entry.path), [orphan]);
});

void test("a spent budget reports the root being walked and every root not reached as unfinished (D-1401)", (t) => {
  const { base, root } = setup(t);
  const second = join(base, "second");
  mkdirSync(second);
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root, second], sweepOptions(audit, { deadlineMs: 0 }));
  assert.deepEqual(result.unfinishedRoots, [root, second]);
  const complete = sweepOrphanTempFiles([root, second], sweepOptions(audit));
  assert.deepEqual(complete.unfinishedRoots, []);
});

void test("a root that does not bind is counted and the other roots are still swept (D-1401)", (t) => {
  const { base, root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  const regular = join(base, "file.txt");
  writeFileSync(regular, "not a directory");
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles(
    [join(base, "missing"), "relative/root", regular, root],
    sweepOptions(audit),
  );
  assert.equal(result.skipped, 3);
  assert.equal(existsSync(orphan), false);
  assert.equal(result.removed.length, 1);
});

void test("F-2: a spent budget on a throwing clock truncates before binding, so unbindable and empty roots are unfinished", (t) => {
  const { base, root } = setup(t);
  const missing = join(base, "missing");
  const audit: TempSweepAuditEntry[] = [];
  const options = sweepOptions(audit, {
    deadlineMs: 0,
    deadlineAt: 0,
    monotonicNow: () => { throw new Error("clock broke"); },
  });
  const result = sweepOrphanTempFiles([missing, root], options);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.unfinishedRoots, [missing, root], "a root that never reaches walk is still unfinished");
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped, 0, "no root was bound once the budget was spent");
  const noRoots = sweepOrphanTempFiles([], options);
  assert.equal(noRoots.truncated, false, "an empty root list has no work to leave unfinished");
  assert.deepEqual(noRoots.unfinishedRoots, []);
});

void test("F-12: a caller clock that throws mid-sweep counts one coded clock failure and truncates", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  let reads = 0;
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, {
    deadlineAt: 1_000_000_000,
    monotonicNow: () => { reads += 1; if (reads === 1) return 1_000; throw new Error("clock broke mid-sweep"); },
  }));
  assert.equal(result.truncated, true);
  assert.deepEqual(result.unfinishedRoots, [root]);
  assert.equal(result.failed, 1, "the clock failure is counted once");
  assert.deepEqual(result.errors, ["STARTUP_BUDGET_EXCEEDED"]);
  assert.equal(existsSync(orphan), true, "nothing is removed once the clock fails");
});

void test("F-12: a caller clock that goes non-finite mid-sweep counts one coded clock failure and truncates", (t) => {
  const { root } = setup(t);
  let reads = 0;
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, {
    deadlineAt: 1_000_000_000,
    monotonicNow: () => { reads += 1; return reads === 1 ? 1_000 : Number.NaN; },
  }));
  assert.equal(result.truncated, true);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.errors, ["STARTUP_BUDGET_EXCEEDED"]);
});

void test("F-7: a throwing monotonicNow without deadlineAt is never read and does not truncate", (t) => {
  const { root } = setup(t);
  const orphan = join(root, `.target.txt.realm-tmp-${HEX}`);
  plant(orphan, OLD_MS);
  let reads = 0;
  const audit: TempSweepAuditEntry[] = [];
  const result = sweepOrphanTempFiles([root], sweepOptions(audit, {
    monotonicNow: () => { reads += 1; throw new Error("clock broke"); },
  }));
  assert.equal(reads, 0, "the injected clock is not read without a deadlineAt");
  assert.equal(result.truncated, false);
  assert.equal(existsSync(orphan), false);
});
