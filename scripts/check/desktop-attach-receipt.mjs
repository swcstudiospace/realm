// Phase 71 desktop attach receipt: validates one admitted attach and writes
// the versioned receipt with a dated sidecar.
//
//   node scripts/check/desktop-attach-receipt.mjs \
//       --session-id <id> --correlation-id <id> --policy-decision allow \
//       --token-hash <64-hex> --timeout-ms <n> \
//       --receipt <record.json> --sidecar <sidecar.json> \
//       [--admission admitted] [--label "desktop disconnected"] [--attached-at <iso>]
//
// The receipt and the sidecar MUST live outside the repository: --receipt and
// --sidecar under the repository root are refused. The raw capability token
// never appears here: the receipt and the sidecar carry only its sha256 hash
// (`capabilityTokenHash` / `tokenHash`); the token itself is never persisted,
// logged, or audited.
//
// Receipt gate (fail-closed, all must hold):
//   1. session id in the safe file-name set,
//   2. correlation id matches the control correlation shape,
//   3. policy decision is the recorded allow decision,
//   4. token hash is a 64-character lowercase hex sha256,
//   5. timeout is a non-negative integer,
//   6. admission is the closed enum (default admitted),
//   7. label is exactly 1 of the 2 text labels (default disconnected).
// Exit 0 writes the receipt (the validated `SC-DesktopAttach` record) and the
// sidecar with verdict "pass". Exit 1 writes the sidecar with verdict
// "refused" (no receipt) and names the failed sub-gate. Exit 2 is bad
// arguments or a receipt/sidecar inside the repository.
//
// Sidecar shape: { sessionId, policyDecision, tokenHash, timeoutMs,
// correlationId, attached, verdict, date }. tokenHash is null on refusal.
// The date is the UTC calendar day (YYYY-MM-DD).
//
// Refs: phase 71 U2; API-DesktopAttach 1.0.0; SC-DesktopAttach v1.0.0 (C16;
// closed keys, closed enums, token-hash shape per
// src/runtime/desktop-attach.ts `validateDesktopAttachRecord`).

import { dirname, resolve, sep } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/;
const POLICY_DECISION = "allow";
const ADMISSIONS = Object.freeze(["refused-until-phase-71", "admitted"]);
const LABELS = Object.freeze(["desktop disconnected", "desktop connected"]);

export const ATTACH_RECEIPT_GATE = Object.freeze({
  policyDecision: POLICY_DECISION,
  defaultAdmission: ADMISSIONS[1],
  defaultLabel: LABELS[0],
  schemaVersion: 1,
});

export function isUnderRepo(path) {
  const absolute = resolve(path);
  return absolute === ROOT || absolute.startsWith(ROOT + sep);
}

export function parseAttachReceiptArgs(argv) {
  const options = {
    sessionId: null,
    correlationId: null,
    policyDecision: null,
    tokenHash: null,
    timeoutMs: null,
    admission: ATTACH_RECEIPT_GATE.defaultAdmission,
    label: ATTACH_RECEIPT_GATE.defaultLabel,
    attachedAt: null,
    receipt: null,
    sidecar: null,
  };
  const takesValue = new Set([
    "--session-id",
    "--correlation-id",
    "--policy-decision",
    "--token-hash",
    "--timeout-ms",
    "--admission",
    "--label",
    "--attached-at",
    "--receipt",
    "--sidecar",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!takesValue.has(flag) || index + 1 >= argv.length) {
      throw new Error(
        "usage: desktop-attach-receipt.mjs --session-id <id> --correlation-id <id> --policy-decision allow --token-hash <hex> --timeout-ms <n> --receipt <record.json> --sidecar <sidecar.json> [--admission admitted] [--label <label>] [--attached-at <iso>]",
      );
    }
    index += 1;
    const value = argv[index];
    if (flag === "--session-id") {
      options.sessionId = value;
    } else if (flag === "--correlation-id") {
      options.correlationId = value;
    } else if (flag === "--policy-decision") {
      options.policyDecision = value;
    } else if (flag === "--token-hash") {
      options.tokenHash = value;
    } else if (flag === "--timeout-ms") {
      options.timeoutMs = value;
    } else if (flag === "--admission") {
      options.admission = value;
    } else if (flag === "--label") {
      options.label = value;
    } else if (flag === "--attached-at") {
      options.attachedAt = value;
    } else if (flag === "--receipt") {
      options.receipt = value;
    } else {
      options.sidecar = value;
    }
  }
  if (
    options.sessionId === null ||
    options.correlationId === null ||
    options.policyDecision === null ||
    options.tokenHash === null ||
    options.timeoutMs === null ||
    options.receipt === null ||
    options.sidecar === null
  ) {
    throw new Error(
      "usage: desktop-attach-receipt.mjs --session-id <id> --correlation-id <id> --policy-decision allow --token-hash <hex> --timeout-ms <n> --receipt <record.json> --sidecar <sidecar.json> [--admission admitted] [--label <label>] [--attached-at <iso>]",
    );
  }
  return options;
}

// Returns one refusal per failed sub-gate, in gate order. Empty means the
// attach receipt validates and may be written.
export function gateAttachReceipt(options) {
  const refusals = [];
  if (options.sessionId === null || !SESSION_ID_PATTERN.test(options.sessionId)) {
    refusals.push("session-id");
  }
  if (options.correlationId === null || !CORRELATION_ID_PATTERN.test(options.correlationId)) {
    refusals.push("correlation-id");
  }
  if (options.policyDecision !== ATTACH_RECEIPT_GATE.policyDecision) {
    refusals.push("policy-decision");
  }
  if (options.tokenHash === null || !TOKEN_HASH_PATTERN.test(options.tokenHash)) {
    refusals.push("token-hash");
  }
  if (options.timeoutMs === null || !/^\d+$/.test(options.timeoutMs) || !Number.isSafeInteger(Number(options.timeoutMs))) {
    refusals.push("timeout-ms");
  }
  if (!ADMISSIONS.includes(options.admission)) {
    refusals.push("admission");
  }
  if (!LABELS.includes(options.label)) {
    refusals.push("label");
  }
  return refusals;
}

export function buildAttachRecord(options, attachedAt) {
  return {
    sessionId: options.sessionId,
    correlationId: options.correlationId,
    schemaVersion: ATTACH_RECEIPT_GATE.schemaVersion,
    admission: options.admission,
    label: options.label,
    attached: true,
    policyDecision: options.policyDecision,
    timeoutMs: Number(options.timeoutMs),
    capabilityTokenHash: options.tokenHash,
    attachedAt,
  };
}

export function writeSidecar(path, sidecar) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(sidecar, null, 2)}\n`);
}

export function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function main(argv) {
  let options;
  try {
    options = parseAttachReceiptArgs(argv);
  } catch (error) {
    console.error(`desktop-attach-receipt: ${error instanceof Error ? error.message : "invalid input"}`);
    return 2;
  }
  if (isUnderRepo(options.receipt) || isUnderRepo(options.sidecar)) {
    console.error("desktop-attach-receipt: receipt and sidecar must live outside the repository");
    return 2;
  }
  const attachedAt = options.attachedAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(attachedAt))) {
    console.error("desktop-attach-receipt: --attached-at must be a parseable timestamp");
    return 2;
  }
  const refusals = gateAttachReceipt(options);
  if (refusals.length > 0) {
    writeSidecar(resolve(options.sidecar), {
      sessionId: options.sessionId,
      policyDecision: options.policyDecision,
      tokenHash: null,
      timeoutMs: null,
      correlationId: options.correlationId,
      attached: false,
      verdict: "refused",
      date: utcDay(),
    });
    for (const refusal of refusals) {
      console.error(`desktop-attach-receipt: refused: ${refusal}`);
    }
    return 1;
  }
  const record = buildAttachRecord(options, attachedAt);
  mkdirSync(dirname(resolve(options.receipt)), { recursive: true });
  writeFileSync(resolve(options.receipt), `${JSON.stringify(record, null, 2)}\n`);
  writeSidecar(resolve(options.sidecar), {
    sessionId: record.sessionId,
    policyDecision: record.policyDecision,
    tokenHash: record.capabilityTokenHash,
    timeoutMs: record.timeoutMs,
    correlationId: record.correlationId,
    attached: true,
    verdict: "pass",
    date: utcDay(),
  });
  console.log(`desktop-attach-receipt: receipt for ${record.sessionId} written`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
