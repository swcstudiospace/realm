import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import fs, { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import {
  appendAudit,
  summarizeExec,
  type AuditEntryInput,
} from "../../src/audit/log.js";
import { AUDIT_LINE_MAX_BYTES, verifyAuditFile } from "../../src/audit/chain.js";
import { startTicksOf } from "../../src/session/proc-identity.js";

const SESSION = "11111111-2222-4333-8444-555555555555";
const HEX64 = "a".repeat(64);

function withStateDir(run: (stateDir: string) => void): void {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  try {
    run(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

function auditFile(stateDir: string): string {
  return join(stateDir, "audit", `${SESSION}.jsonl`);
}

function readLines(stateDir: string): string[] {
  const text = readFileSync(auditFile(stateDir), "utf8");
  assert.equal(text.endsWith("\n"), true, "the file ends with a newline");
  return text.slice(0, -1).split("\n");
}

void test("each append adds one JSON object per line at <stateDir>/audit/<sessionId>.jsonl (AUD-01)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", path: "a.txt", bytes: 5, sha256: HEX64 });
    appendAudit(stateDir, { sessionId: SESSION, tool: "list", outcome: "ok", path: ".", bytes: 0 });
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "PATH_ESCAPE", path: "b.txt" });

    const lines = readLines(stateDir);
    assert.equal(lines.length, 3);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(parsed[0]?.["tool"], "read");
    assert.equal(parsed[1]?.["tool"], "list");
    assert.equal(parsed[2]?.["outcome"], "PATH_ESCAPE");
  });
});

void test("an entry carries at, sessionId, tool, outcome, path, bytes, and sha256 (AUD-01, D-42)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", path: "a.txt", bytes: 7, sha256: HEX64 });
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as Record<string, unknown>;
    assert.deepEqual(Object.keys(entry).sort(), ["at", "bytes", "outcome", "path", "prev", "seq", "sessionId", "sha256", "tool"]);
    assert.equal(entry["sessionId"], SESSION);
    assert.equal(entry["tool"], "write");
    assert.equal(entry["outcome"], "ok");
    assert.equal(entry["path"], "a.txt");
    assert.equal(entry["bytes"], 7);
    assert.equal(entry["sha256"], HEX64);
    assert.equal(Number.isNaN(Date.parse(String(entry["at"]))), false);
  });
});

void test("the audit file and its directory are created with modes 0600 and 0700 (AUD-01, D-42)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
    assert.equal(statSync(auditFile(stateDir)).mode & 0o777, 0o600);
    assert.equal(statSync(join(stateDir, "audit")).mode & 0o777, 0o700);
  });
});

void test("a pre-existing audit file with a wider mode is narrowed to 0600 on append (AUD-01)", () => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    writeFileSync(auditFile(stateDir), "");
    chmodSync(auditFile(stateDir), 0o644);
    appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
    assert.equal(statSync(auditFile(stateDir)).mode & 0o777, 0o600);
  });
});

void test("redaction runs before the append: a secret in path or argv never reaches the file (AUD-01, T-02-08)", () => {
  withStateDir((stateDir) => {
    const SECRET_PATH = "ghp_SECRETPATHTOKEN0123456789";
    const SECRET_FLAG = "SECRETFLAGVALUE42";
    appendAudit(stateDir, {
      sessionId: SESSION,
      tool: "exec",
      outcome: "ok",
      path: SECRET_PATH,
      execSummary: summarizeExec({ argv: ["curl", `--token=${SECRET_FLAG}`] }),
    });
    const text = readFileSync(auditFile(stateDir), "utf8");
    assert.equal(text.includes(SECRET_PATH), false);
    assert.equal(text.includes(SECRET_FLAG), false);
    assert.match(text, /\[REDACTED\]/);
  });
});

void test("a write entry never carries a content field, even when a caller passes one (D-42)", () => {
  withStateDir((stateDir) => {
    const SENTINEL = "WRITE-CONTENT-SENTINEL-9f2";
    const input = {
      sessionId: SESSION,
      tool: "write",
      outcome: "ok",
      path: "notes.txt",
      bytes: SENTINEL.length,
      sha256: HEX64,
      content: SENTINEL,
    } as AuditEntryInput;
    appendAudit(stateDir, input);
    const text = readFileSync(auditFile(stateDir), "utf8");
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as Record<string, unknown>;
    assert.equal("content" in entry, false);
    assert.equal(text.includes(SENTINEL), false);
  });
});

void test("a shell exec entry records only script byte length and sha256, never the script (D-42)", () => {
  withStateDir((stateDir) => {
    const SCRIPT = "echo SHELLSCRIPTSENTINEL | wc -c";
    appendAudit(stateDir, {
      sessionId: SESSION,
      tool: "exec",
      outcome: "ok",
      execSummary: summarizeExec({ shell: true, script: SCRIPT }),
    });
    const text = readFileSync(auditFile(stateDir), "utf8");
    assert.equal(text.includes("SHELLSCRIPTSENTINEL"), false);
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as { execSummary: Record<string, unknown> };
    assert.deepEqual(entry.execSummary, {
      shell: true,
      scriptBytes: Buffer.byteLength(SCRIPT, "utf8"),
      sha256: createHash("sha256").update(SCRIPT, "utf8").digest("hex"),
    });
  });
});

void test("a shell script's recorded length is its UTF-8 byte length, not its character count (D-42)", () => {
  const summary = summarizeExec({ shell: true, script: "é" });
  assert.deepEqual(summary, {
    shell: true,
    scriptBytes: 2,
    sha256: createHash("sha256").update("é", "utf8").digest("hex"),
  });
});

void test("an argv exec entry records argv after redaction (D-42)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, {
      sessionId: SESSION,
      tool: "exec",
      outcome: "ok",
      execSummary: summarizeExec({ argv: ["ls", "-la", "--password=ARGVSECRETVALUE"] }),
    });
    const text = readFileSync(auditFile(stateDir), "utf8");
    assert.equal(text.includes("ARGVSECRETVALUE"), false);
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as { execSummary: { argv: string[] } };
    assert.deepEqual(entry.execSummary.argv, ["ls", "-la", "--password=[REDACTED]"]);
  });
});

void test("an error outcome is recorded as its catalogue code (D-42)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "exec", outcome: "SHELL_NOT_ALLOWED" });
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as Record<string, unknown>;
    assert.equal(entry["outcome"], "SHELL_NOT_ALLOWED");
  });
});

void test("a session id that could leave the audit directory is refused with SCHEMA_INVALID and nothing is written (AUD-01)", () => {
  withStateDir((stateDir) => {
    const escapeName = `realm-audit-escape-${String(process.pid)}`;
    for (const sessionId of [`../${escapeName}`, "a/b", "", ".hidden", "x".repeat(129)]) {
      assert.throws(
        () => {
          appendAudit(stateDir, { sessionId, tool: "write", outcome: "ok" });
        },
        (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
        sessionId,
      );
    }
    assert.equal(statSync(join(stateDir, `${escapeName}.jsonl`), { throwIfNoEntry: false }), undefined);
    assert.equal(statSync(join(stateDir, "audit"), { throwIfNoEntry: false }), undefined);
  });
});

function withStateAndOutside(run: (stateDir: string, outside: string) => void): void {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  const outside = mkdtempSync(join(tmpdir(), "realm-audit-outside-"));
  try {
    run(stateDir, outside);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}

function isAuditWriteFailed(error: unknown): boolean {
  return error instanceof RealmError && error.code === "AUDIT_WRITE_FAILED";
}

void test("an audit path that is not a directory fails with AUDIT_WRITE_FAILED and writes nothing (AUD-01)", () => {
  withStateDir((stateDir) => {
    writeFileSync(join(stateDir, "audit"), "not a directory");
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok" });
      },
      isAuditWriteFailed,
    );
    assert.equal(readFileSync(join(stateDir, "audit"), "utf8"), "not a directory");
  });
});

void test("an audit directory that is a symlink out of stateDir is refused with AUDIT_WRITE_FAILED and nothing is written (AUD-01)", () => {
  withStateAndOutside((stateDir, outside) => {
    symlinkSync(outside, join(stateDir, "audit"), "dir");
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok" });
      },
      isAuditWriteFailed,
    );
    assert.deepEqual(readdirSync(outside), []);
  });
});

void test("an audit file that is a symlink out of stateDir is refused with AUDIT_WRITE_FAILED and the outside file is unchanged (AUD-01)", () => {
  withStateAndOutside((stateDir, outside) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    const target = join(outside, "target.jsonl");
    const original = "original\n";
    writeFileSync(target, original);
    symlinkSync(target, auditFile(stateDir));
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok" });
      },
      isAuditWriteFailed,
    );
    assert.equal(readFileSync(target, "utf8"), original);
  });
});

void test("a FIFO at the session's audit path makes the append fail with AUDIT_WRITE_FAILED within a bounded time (AUD-01)", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-fifo-"));
  try {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    const fifo = auditFile(stateDir);
    execFileSync("mkfifo", [fifo]);
    // The append runs in a child process so a blocking open cannot hang the suite.
    const script = [
      "const { appendAudit } = await import(process.env.REALM_TEST_MODULE);",
      'let code = "NO_ERROR";',
      "try {",
      '  appendAudit(process.env.REALM_TEST_STATE_DIR, { sessionId: process.env.REALM_TEST_SESSION, tool: "read", outcome: "ok" });',
      "} catch (error) {",
      '  code = error?.code ?? "UNKNOWN";',
      "}",
      "process.stdout.write(code);",
    ].join("\n");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        REALM_TEST_MODULE: new URL("../../src/audit/log.js", import.meta.url).href,
        REALM_TEST_STATE_DIR: stateDir,
        REALM_TEST_SESSION: SESSION,
      },
      timeout: 5000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "AUDIT_WRITE_FAILED");
    assert.equal(statSync(fifo).isFIFO(), true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

void test("TOOL-03: an entry carries its phase when the caller names one, and each phase is its own line (D-90, D-107)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "admission", path: "a.txt" });
    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", path: "a.txt", bytes: 7, sha256: HEX64 });

    const lines = readLines(stateDir).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.["phase"], "admission");
    assert.equal(lines[1]?.["phase"], "result");
    assert.equal(lines[0]["outcome"], "ok");
    assert.equal(lines[1]["outcome"], "ok");
  });
});

void test("TOOL-03: an entry with no phase has no phase key, so the pre-stage shape is unchanged (D-107)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "list", outcome: "ok", path: "." });
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as Record<string, unknown>;
    assert.equal("phase" in entry, false);
    assert.deepEqual(Object.keys(entry).sort(), ["at", "outcome", "path", "prev", "seq", "sessionId", "tool"]);
  });
});

// Replaces fs.fsyncSync for the length of one test and republishes it to the ES module named
// exports, which src/audit/log.ts imports. The spy records whether each synced descriptor is a
// directory and calls the real fsync unless it is told to fail.
function spyOnFsync(t: TestContext, failure?: Error): { readonly calls: boolean[] } {
  const calls: boolean[] = [];
  const real = fs.fsyncSync;
  const mocked = t.mock.method(fs, "fsyncSync", (fd: number): void => {
    calls.push(fs.fstatSync(fd).isDirectory());
    if (failure !== undefined) {
      throw failure;
    }
    real(fd);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return { calls };
}

void test("R10: the first append to a new log flushes the file and then the directory, and a later append flushes only the file", (t) => {
  const spy = spyOnFsync(t);
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", phase: "result", path: "a.txt" });
    assert.deepEqual(spy.calls, [false, true]);
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", phase: "result", path: "b.txt" });
    assert.deepEqual(spy.calls, [false, true, false]);
    assert.equal(readLines(stateDir).length, 2);
  });
});

void test("R10: a failed fsync is reported as AUDIT_WRITE_FAILED with no raw error text", (t) => {
  spyOnFsync(t, new Error("EIO: i/o error, fsync '/secret/path'"));
  withStateDir((stateDir) => {
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", path: "a.txt" });
      },
      (error: unknown) =>
        isAuditWriteFailed(error) && error instanceof RealmError && !error.message.includes("/secret/path"),
    );
  });
});

void test("R10: a failed directory fsync after a durable line is AUDIT_WRITE_FAILED although the line is already in the file", (t) => {
  const real = fs.fsyncSync;
  const mocked = t.mock.method(fs, "fsyncSync", (fd: number): void => {
    if (fs.fstatSync(fd).isDirectory()) {
      throw new Error("EIO: i/o error, fsync '/secret/dir'");
    }
    real(fd);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  withStateDir((stateDir) => {
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", path: "a.txt" });
      },
      (error: unknown) =>
        isAuditWriteFailed(error) && error instanceof RealmError && !error.message.includes("/secret/dir"),
    );
    assert.equal(readLines(stateDir).length, 1);
  });
});

void test("CRASH-02: a reconciliation entry round-trips with its phase and the AUDIT_OUTCOME_UNKNOWN code (D-1403)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, {
      sessionId: SESSION,
      tool: "exec",
      outcome: "AUDIT_OUTCOME_UNKNOWN",
      phase: "reconciliation",
      execSummary: { argv: ["make", "build"] },
    });
    const entry = JSON.parse(readLines(stateDir)[0] ?? "") as Record<string, unknown>;
    assert.equal(entry["phase"], "reconciliation");
    assert.equal(entry["outcome"], "AUDIT_OUTCOME_UNKNOWN");
    assert.equal(entry["tool"], "exec");
    assert.deepEqual(entry["execSummary"], { argv: ["make", "build"] });
  });
});

void test("CRASH-02: an append to a file whose last line has no newline yields two valid lines, not one glued line (D-1403)", () => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    const first = JSON.stringify({ at: "2026-10-29T00:00:00.000Z", sessionId: SESSION, tool: "write", outcome: "ok", phase: "admission", path: "a.txt" });
    writeFileSync(auditFile(stateDir), first);

    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", path: "a.txt" });

    const lines = readLines(stateDir);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], first);
    assert.equal((JSON.parse(lines[1] ?? "") as Record<string, unknown>)["phase"], "result");
  });
});

void test("SPE-47106: an append after a line cut short by a crash salvages the cut line verbatim and resumes (replaces the item 15 refusal, which bricked the log)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "admission", path: "a.txt" });
    const firstLine = readLines(stateDir)[0] ?? "";
    // A crash mid-append: a valid first line, then a second line cut short with no newline.
    const torn = '{"at":"2026-10-29T00:00:00.000Z","sessionId":"x","tool":"wri';
    fs.appendFileSync(auditFile(stateDir), torn);

    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", path: "a.txt" });
    const text = readFileSync(auditFile(stateDir), "utf8");
    assert.equal(text.startsWith(`${firstLine}\n${torn}\n`), true);
    const lines = readLines(stateDir);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], firstLine);
    assert.equal(lines[1], torn);
    const recovered = JSON.parse(lines[2] ?? "") as Record<string, unknown>;
    assert.equal(recovered["phase"], "result");
    assert.equal(recovered["seq"], 2);
  });
});

void test("CRASH-02: a file that ends with a newline gets no extra blank line, and an empty file gets none either (D-1403)", () => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    writeFileSync(auditFile(stateDir), "");
    appendAudit(stateDir, { sessionId: SESSION, tool: "list", outcome: "ok" });
    appendAudit(stateDir, { sessionId: SESSION, tool: "list", outcome: "ok" });
    const lines = readLines(stateDir);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal((JSON.parse(line) as Record<string, unknown>)["tool"], "list");
    }
  });
});

void test("an oversize append fails with AUDIT_WRITE_FAILED and leaves the file unchanged (OBS-01)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", path: "a.txt" });
    const before = readFileSync(auditFile(stateDir), "utf8");
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", path: "x".repeat(AUDIT_LINE_MAX_BYTES) });
      },
      isAuditWriteFailed,
    );
    assert.equal(readFileSync(auditFile(stateDir), "utf8"), before);
  });
});

void test("CAPT-07: host and kid are written after upId only when present, and an entry with neither is the pre-token shape", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", path: "a.txt", upId: "up-1" });
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", path: "a.txt", upId: "up-1", host: "cursor", kid: "k1" });
    const [plain, tokened] = readLines(stateDir);
    const plainKeys = Object.keys(JSON.parse(plain ?? "") as Record<string, unknown>);
    assert.deepEqual(plainKeys, ["seq", "prev", "at", "sessionId", "upId", "tool", "outcome", "path"].filter((key) => plainKeys.includes(key)));
    assert.equal(plainKeys.includes("host"), false);
    assert.equal(plainKeys.includes("kid"), false);
    const tokenedKeys = Object.keys(JSON.parse(tokened ?? "") as Record<string, unknown>);
    assert.equal(tokenedKeys.indexOf("host"), tokenedKeys.indexOf("upId") + 1);
    assert.equal(tokenedKeys.indexOf("kid"), tokenedKeys.indexOf("host") + 1);
  });
});

void test("CAPT-07: the plain 0.4.3 line shape is byte-identical apart from the timestamp and the chain fields", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", phase: "admission", path: "a.txt", correlationId: "c1" });
    const text = readLines(stateDir)[0] ?? "";
    const stripped = text.replace(/"at":"[^"]*"/, '"at":"T"');
    assert.match(stripped, /^\{"seq":1,"prev":"0{64}","at":"T","sessionId":"[^"]+","correlationId":"c1","tool":"read","outcome":"ok","phase":"admission","path":"a\.txt"\}$/);
  });
});

void test("CAPT-07: host and kid pattern boundaries are enforced and a mismatch writes nothing", () => {
  withStateDir((stateDir) => {
    const ok: readonly { host: string; kid: string }[] = [
      { host: "a", kid: "k" },
      { host: `a${"b".repeat(31)}`, kid: "k".repeat(16) },
      { host: "kimi-code", kid: "k1" },
    ];
    for (const principal of ok) {
      appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", ...principal });
    }
    assert.equal(readLines(stateDir).length, 3);
    const bad: readonly { host: string; kid: string }[] = [
      { host: "Cursor", kid: "k1" },
      { host: "", kid: "k1" },
      { host: `a${"b".repeat(32)}`, kid: "k1" },
      { host: "1a", kid: "k1" },
      { host: "cursor", kid: "k".repeat(17) },
      { host: "cursor", kid: "" },
      { host: "cursor", kid: "K1" },
      { host: "cursor", kid: "k-1" },
    ];
    for (const principal of bad) {
      assert.throws(
        () => {
          appendAudit(stateDir, { sessionId: SESSION, tool: "read", outcome: "ok", ...principal });
        },
        (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      );
    }
    assert.equal(readLines(stateDir).length, 3, "nothing was written for a mismatch");
  });
});

void test("refresh.begin and refresh.end audit lines round-trip their tool names (session refresh contract)", () => {
  withStateDir((stateDir) => {
    appendAudit(stateDir, { sessionId: SESSION, tool: "refresh.begin", outcome: "ok", phase: "admission" });
    appendAudit(stateDir, { sessionId: SESSION, tool: "refresh.end", outcome: "ok", phase: "result" });
    const lines = readLines(stateDir);
    assert.equal(lines.length, 2);
    assert.equal((JSON.parse(lines[0] ?? "") as Record<string, unknown>)["tool"], "refresh.begin");
    assert.equal((JSON.parse(lines[1] ?? "") as Record<string, unknown>)["tool"], "refresh.end");
    assert.equal((JSON.parse(lines[1] ?? "") as Record<string, unknown>)["outcome"], "ok");
  });
});

void test("appends from concurrent processes keep one verifiable chain", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  try {
    const script = `
      const { appendAudit } = await import(${JSON.stringify(new URL("../../src/audit/log.js", import.meta.url).href)});
      for (let i = 0; i < 40; i += 1) {
        appendAudit(${JSON.stringify(stateDir)}, { sessionId: ${JSON.stringify(SESSION)}, tool: "status", outcome: "ok" });
      }
    `;
    const writers = Array.from({ length: 4 }, () =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 30_000 }),
    );
    await Promise.all(writers);
    const report = verifyAuditFile(auditFile(stateDir));
    assert.equal(report.ok, true);
    assert.equal(report.chainedLines, 160);
    assert.deepEqual(readdirSync(join(stateDir, "audit")), [`${SESSION}.jsonl`]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

void test("a lock left by a writer that is gone does not block the next append", () => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${auditFile(stateDir)}.lock`, `${String(exited)}:1:0000000000000000`);
    appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
    assert.equal(readLines(stateDir).length, 1);
    assert.deepEqual(readdirSync(join(stateDir, "audit")), [`${SESSION}.jsonl`]);
  });
});

void test("a lock that cannot be read at first is retried until it is released", (t) => {
  withStateDir((stateDir) => {
    const lock = `${auditFile(stateDir)}.lock`;
    mkdirSync(lock, { recursive: true });
    const wait = Atomics.wait.bind(Atomics);
    // The path is vacated while the writer waits between two attempts.
    t.mock.method(Atomics, "wait", (cells: Int32Array, index: number, value: number, timeout?: number) => {
      rmSync(lock, { recursive: true, force: true });
      return wait(cells, index, value, timeout);
    });
    appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
    assert.equal(readLines(stateDir).length, 1);
  });
});

void test("an old lock is kept while its owner lives and taken over once the pid names another process", () => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    const lock = `${auditFile(stateDir)}.lock`;
    const ticks = startTicksOf(process.pid) ?? 0;
    const append = (): void => {
      appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
    };
    writeFileSync(lock, `${String(process.pid)}:${String(ticks)}:0000000000000000`);
    utimesSync(lock, new Date(0), new Date(0));
    assert.throws(append, { code: "AUDIT_WRITE_FAILED" });
    writeFileSync(lock, `${String(process.pid)}:${String(ticks + 1)}:0000000000000000`);
    append();
    assert.equal(readLines(stateDir).length, 1);
  });
});

void test("a takeover judged on a gone owner never removes the lock a live writer published meanwhile", (t) => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "audit"), { recursive: true });
    const lock = `${auditFile(stateDir)}.lock`;
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, `${String(exited)}:1:0000000000000000`);
    const successor = `${String(process.pid)}:${String(startTicksOf(process.pid) ?? 0)}:ffffffffffffffff`;
    const kill = process.kill.bind(process);
    const rename = fs.renameSync;
    // Another contender takes the dead lock over and publishes its own while this one is still judging it.
    t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      if (pid === exited) {
        writeFileSync(lock, successor);
      }
      return kill(pid, signal);
    });
    // A third writer publishes into the path the moment it is vacated.
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (from === lock) {
        writeFileSync(lock, `${successor.slice(0, -1)}0`);
      }
    });
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => {
          appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
        },
        { code: "AUDIT_WRITE_FAILED" },
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(lock, "utf8"), successor);
  });
});

void test("a writer whose lock was taken over leaves the successor's lock in place", (t) => {
  withStateDir((stateDir) => {
    const lock = `${auditFile(stateDir)}.lock`;
    const successor = `${String(process.pid)}:ffffffffffffffff`;
    const fsync = fs.fsyncSync;
    // The takeover happens while the first writer stalls in its fsync.
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.existsSync(lock)) {
        writeFileSync(lock, successor);
      }
      fsync(fd);
    });
    syncBuiltinESMExports();
    try {
      appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(lock, "utf8"), successor);
  });
});
