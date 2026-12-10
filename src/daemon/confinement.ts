// Seccomp confinement refusal (2026-12-10 live incident). A daemon launched from a supervised agent exec inherits the
// launcher's seccomp filter. A USER_NOTIF filter forwards every file-mutation syscall to an external userspace supervisor;
// while that supervisor lives the writes are approved, and when it exits the same syscalls fail with ENOSYS: atomic writes
// report WRITE_NOT_ATOMIC, audit appends AUDIT_WRITE_FAILED, and the daemon's probe children fail as OPENSHELL_GATEWAY_LOST.
// A seccomp filter cannot be removed in process, so the launcher and the daemon entry refuse under one, fail closed.
// Linux is the only verified platform. An unreadable or malformed /proc/self/status is unknown, not confined: the check
// refuses only proven confinement, the same posture proc-identity.ts takes for an unreadable /proc entry.

import { readFileSync } from "node:fs";
import { makeRealmError } from "../core/errors.js";

const SELF_STATUS = "/proc/self/status";
const SECCOMP_FIELD = "Seccomp:";

// The Seccomp field of a /proc/<pid>/status text: 0 disabled, 1 strict, 2 filter. Null when the field is absent or its
// value is not a non-negative integer.
function seccompModeOf(text: string): number | null {
  for (const line of text.split("\n")) {
    if (!line.startsWith(SECCOMP_FIELD)) {
      continue;
    }
    const value = Number(line.slice(SECCOMP_FIELD.length).trim());
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  return null;
}

function readSelfStatus(): string {
  return readFileSync(SELF_STATUS, "utf8");
}

// Refuses with DAEMON_CONFINED when this process runs under any seccomp mode (strict or filter). The reader is a seam:
// production reads /proc/self/status; a test hands in the status text. A reader that throws, or a text without a readable
// Seccomp field, is unknown confinement and passes.
export function refuseWhenConfined(readStatus: () => string = readSelfStatus): void {
  let text: string;
  try {
    text = readStatus();
  } catch {
    return;
  }
  const mode = seccompModeOf(text);
  if (mode !== null && mode !== 0) {
    throw makeRealmError("DAEMON_CONFINED");
  }
}
