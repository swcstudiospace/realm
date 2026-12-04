// Phase 75 hardening threat rows (SPE-41499).
// The n6 R1-R7 desktop threat table, as data: every row names the threat, the
// mitigation that already enforces it in the repository, and the exact
// evidence file:line where that mitigation lives. Rows are frozen data, never
// a silent map: a missing or mistyped field is a defect of the row, and
// isThreatRowComplete fails it closed. This module is pure: no I/O, no
// environment access, no runtime import from the modules it cites — the
// evidence is by reference (file:line), so a drift in the cited code is
// visible to the reader instead of hidden behind an import.

export interface ThreatRow {
  readonly id: string;
  readonly group: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7";
  readonly threat: string;
  readonly mitigation: string;
  readonly evidenceFile: string;
  readonly evidenceLine: number;
  /** The same evidence as one "file:line" string, for log/audit readers. */
  readonly evidence: string;
}

function row(
  id: string,
  group: ThreatRow["group"],
  threat: string,
  mitigation: string,
  evidenceFile: string,
  evidenceLine: number,
): ThreatRow {
  return Object.freeze({ id, group, threat, mitigation, evidenceFile, evidenceLine, evidence: `${evidenceFile}:${String(evidenceLine)}` });
}

// 19 rows covering n6 R1-R7. R5-1..R5-4 are the input-validation /
// traversal / credential-path rows; R6-3/R6-4 are the redaction rows
// (screen-pixels never in audit/logs, no-clipboard-exfil default).
export const THREAT_ROWS: readonly ThreatRow[] = Object.freeze([
  // R1 — session container hardening.
  row("R1-1", "R1", "Foreign container adopted as a session sandbox.", "Daemon owns sessions; labels plus recorded container id must match and the hardening verifier runs before serving.", "src/runtime/hardening.ts", 374),
  row("R1-2", "R1", "Verifier-failing container served to a workload.", "verifyInspect checks every property on its own; a missing, mistyped or unrecognised field fails that property and nothing defaults safe.", "src/runtime/hardening.ts", 374),
  row("R1-3", "R1", "Container breakout to the host via privileged or host-networked config.", "Frozen hardening profile pins caps, namespaces, mounts and limits; host networking is refused at config load.", "src/runtime/hardening.ts", 63),
  // R2 — daemon channel bounds.
  row("R2-1", "R2", "Spoofed daemon/socket by another local user.", "Socket directory 0700 and socket 0600, user-only; attach is by connecting, never by a detachable claim.", "src/daemon/channel.ts", 84),
  row("R2-2", "R2", "Oversized control line exhausting the channel buffer.", "Request lines are capped at MAX_CONTROL_LINE_BYTES; a longer line is refused unread with a null-id SCHEMA_INVALID reply.", "src/daemon/channel.ts", 84),
  // R3 — input validation shape.
  row("R3-1", "R3", "Unknown or extra keys smuggling unvalidated semantics.", "Closed ACCEPTED_KEYS set: any key outside the set is SCHEMA_INVALID, with no field value echoed.", "src/validate/machine-input.ts", 86),
  row("R3-2", "R3", "Unpinned or desktop runtime image admitted.", "Image must match the digest-pin pattern and name no desktop variant; anything else is SCHEMA_INVALID.", "src/validate/machine-input.ts", 103),
  // R4 — network / egress boundary.
  row("R4-1", "R4", "Host networking requested through the runtime config.", "DENIED_KEYS names host-networking and driver-escape keys explicitly; the closed key set refuses them.", "src/runtime/config.ts", 48),
  row("R4-2", "R4", "Config load accepting a non-digest-pinned image.", "loadRuntimeConfig requires the digest-pin pattern (IMAGE_PATTERN) and absolute canonical roots.", "src/runtime/config.ts", 33),
  // R5 — path safety (input validation + traversal/credential denial evidence).
  row("R5-1", "R5", "Traversal path (/srv/../etc) escaping the pinned root.", "isCanonicalAbsolute requires an absolute path in normal form: normalize() must leave it unchanged, so any unresolved .., . or duplicate separator is SCHEMA_INVALID.", "src/validate/machine-input.ts", 60),
  row("R5-2", "R5", "Credential-shaped workspace/state path (.ssh, .env, *.pem) admitted.", "isCredentialPath applies the fs credential-path denial (isCredentialDenied) to the canonical absolute path; a denied shape is SCHEMA_INVALID.", "src/validate/machine-input.ts", 68),
  row("R5-3", "R5", "Credential path reached through a symlink or nested segment.", "Callers run PATH_ESCAPE canonicalization first and match the denied shapes on the canonical relative path, so a symlink into ~/.ssh is denied.", "src/fs/credentials.ts", 40),
  row("R5-4", "R5", "Credential denial bypassed by an unlisted denied shape.", "CREDENTIAL_PATTERNS is one frozen constant of denied shapes (.env, **/.ssh/**, id_rsa, **/*.pem, **/*.key, .aws/credentials and kin); new shapes are added there, never as a silent map elsewhere.", "src/fs/credentials.ts", 13),
  // R6 — redaction and exfiltration.
  row("R6-1", "R6", "Secret values (tokens, keys, passwords) in audit lines.", "Audit redaction has two layers: a credential-named key layer and a credential-shaped value layer; anything unsafely walkable is replaced with [REDACTED].", "src/audit/redact.ts", 21),
  row("R6-2", "R6", "Token, key or payload values in refused-request log lines.", "redactForLog allowlists only host, kid, session id, tool name and refusal class, after delegating credential redaction to redactValue; skipped subtrees are never descended into.", "src/validate/redact.ts", 161),
  row("R6-3", "R6", "Screen pixels / screenshot bytes or hashes in audit lines or logs.", "The image descriptor carries wire names only (width, height, format, hash, area) — never pixel data; isScreenContentAbsent proves a log/audit line carries no screenshot bytes, hash or b64 fragment (src/harden/screen-audit.ts).", "src/desktop/tools.ts", 119),
  row("R6-4", "R6", "Clipboard file transfer exfiltrating session bytes by default.", "clipboardTransfer is denied by default on the session snapshot; transfer is allowed only with an explicit opt-in naming its code, and audit lines matching the narrow clipboard-exfil pattern set are detected (src/harden/clipboard-guard.ts).", "src/harden/clipboard-guard.ts", 1),
  // R7 — audit integrity.
  row("R7-1", "R7", "Audit line edited, deleted or reordered undetected.", "Hash-chained audit log: seq/prev chain verified at startup; the chain head is recovered from the last line and breaks name the first broken line.", "src/audit/chain.ts", 22),
  row("R7-2", "R7", "Admission without outcome, or an outcome without admission.", "Every operation records a redacted audit line with a correlation id; admission and result pair share one correlation id or reconciliation marks the stranded admission.", "src/audit/log.ts", 86),
]);

const ROW_ID_PATTERN = /^R[1-7]-[1-9][0-9]*$/;

/** True only when every evidence field of the row is present and well-formed. */
export function isThreatRowComplete(row: ThreatRow): boolean {
  return (
    ROW_ID_PATTERN.test(row.id) &&
    row.group === row.id.slice(0, 2) &&
    typeof row.threat === "string" &&
    row.threat.length > 0 &&
    typeof row.mitigation === "string" &&
    row.mitigation.length > 0 &&
    typeof row.evidenceFile === "string" &&
    row.evidenceFile.length > 0 &&
    Number.isInteger(row.evidenceLine) &&
    row.evidenceLine >= 1 &&
    row.evidence === `${row.evidenceFile}:${String(row.evidenceLine)}`
  );
}

/** The rows of one n6 group (R1..R7), in table order. */
export function threatRowsOfGroup(group: ThreatRow["group"]): readonly ThreatRow[] {
  return THREAT_ROWS.filter((row) => row.group === group);
}
