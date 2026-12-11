// Shared equivocation detector (Phase 93 feature 10, extracted from the CLI's
// equivocationOf): two competing successors at one seq. The builder's
// definition (anchor-digests.ts EquivocationSide/buildEquivocationEvidence) is
// seq + distinct line hash: each side carries its OWN prev and the sides are
// ordered by lineSha256, so grouping is by seq alone, never by prev — forked
// successors that diverge earlier (different prevs) are still competing
// successors at that seq (the F-1 fix). The anchor line supplies the seq; the
// first two distinct line hashes at that seq are the sides. Undefined when the
// anchor is not a parsed successor, or no second distinct successor shares
// its seq — a plain tampered predecessor is a chain break, not an
// equivocation.
//
// Two callers, two read shapes. The offline CLI (`realm audit verify`) reads
// the whole file, as its verifier pass already does, and anchors at the
// reported break, calling detectEquivocationAt over the whole file's lines. The daemon cadence tick must
// never do that per tick: it scans only a bounded tail window
// (detectEquivocationInAuditTail, caps below) and anchors at any
// seq-regress/prev-mismatch break inside the window. A fork whose two
// successors are not both inside the window is invisible to the tick — the
// accepted limit of the bounded scan; the offline CLI still sees it.

import { Buffer } from "node:buffer";
import { buildEquivocationEvidence, equivocationDigest, type EquivocationEvidence, type EquivocationSide } from "./anchor-digests.js";
import { AUDIT_LINE_MAX_BYTES, readAuditTailLines, sha256Hex } from "./chain.js";

// The daemon tail window: at most 64 lines (the chain lookback bound,
// SEQ_LOOKBACK_LINES in chain.ts) and at most one maximum audit line of bytes
// in total, so a tick's scan stays bounded however the log grew. A line over
// AUDIT_LINE_MAX_BYTES is dropped from the window and the scan continues to
// older lines (chain.ts readAuditTailLines), never buffered whole, so an
// over-bound newest line does not hide older forks from the tick. A drop
// between collected segments leaves a zero-length gap marker (counted in
// neither cap): pairing resets at the marker, never threads across the
// seam, and the first post-gap chained line anchors a detection attempt —
// the anchor is only a trigger and the builder validates seq plus distinct
// line hashes, so evidence across the gap stays sound (F-4).
const EQUIVOCATION_TAIL_MAX_LINES = 64;
const EQUIVOCATION_TAIL_MAX_BYTES = AUDIT_LINE_MAX_BYTES;
const HEX64 = /^[0-9a-f]{64}$/;

// One detection: the evidence both surfaces publish. The CLI report carries
// this shape verbatim; the cadence tick enqueues `digest` as the
// `equivocation` kind's rootSha256.
export interface EquivocationDetection {
  readonly evidence: EquivocationEvidence;
  readonly digest: string;
}

function parseRecord(bytes: Uint8Array): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

// The CLI anchor's loose successor shape: any numeric seq and string prev.
// The builder re-validates both (positive safe integer seq, hex64 prev), so a
// malformed side makes the detection undefined, exactly as the CLI path did
// when this logic lived there.
function successorOf(bytes: Uint8Array): { readonly seq: number; readonly prev: string } | undefined {
  const parsed = parseRecord(bytes);
  if (parsed === undefined) {
    return undefined;
  }
  const seq = parsed["seq"];
  const prev = parsed["prev"];
  return typeof seq === "number" && typeof prev === "string" ? { seq, prev } : undefined;
}

// The verifier's chained shape (chain.ts isChained), for the window walk.
function chainedOf(bytes: Uint8Array): { readonly seq: number; readonly prev: string } | undefined {
  const parsed = parseRecord(bytes);
  if (parsed === undefined) {
    return undefined;
  }
  const seq = parsed["seq"];
  const prev = parsed["prev"];
  return typeof seq === "number" &&
    Number.isInteger(seq) &&
    seq >= 1 &&
    seq <= Number.MAX_SAFE_INTEGER &&
    typeof prev === "string" &&
    HEX64.test(prev)
    ? { seq, prev }
    : undefined;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

// The pure core: competing successors at the seq of lines[anchorIndex]
// (0-based). Bounded single pass (F-2): parse first and hash only
// seq-matching lines, skip byte-identical repeats of a found side without
// rehashing, keep at most the two side byte copies, and stop as soon as both
// sides are found. Undefined when the anchor is not a parsed successor, when
// fewer than two distinct successors share its seq, or when the builder
// refuses a side (a malformed prev or seq).
export function detectEquivocationAt(
  lines: readonly Uint8Array[],
  anchorIndex: number,
): EquivocationDetection | undefined {
  const anchorBytes = lines[anchorIndex];
  const anchor = anchorBytes === undefined ? undefined : successorOf(anchorBytes);
  if (anchor === undefined) {
    return undefined;
  }
  let first: EquivocationSide | undefined;
  let second: EquivocationSide | undefined;
  const sideBytes: Uint8Array[] = [];
  for (const bytes of lines) {
    const parsed = successorOf(bytes);
    if (parsed === undefined || parsed.seq !== anchor.seq) {
      continue;
    }
    if (sideBytes.some((seen) => sameBytes(seen, bytes))) {
      continue;
    }
    const lineSha256 = sha256Hex(bytes);
    if (lineSha256 === first?.lineSha256 || lineSha256 === second?.lineSha256) {
      continue;
    }
    sideBytes.push(bytes);
    const side: EquivocationSide = { prev: parsed.prev, lineSha256 };
    if (first === undefined) {
      first = side;
    } else {
      second = side;
    }
    if (second !== undefined) {
      break;
    }
  }
  if (first === undefined || second === undefined) {
    return undefined;
  }
  try {
    const evidence = buildEquivocationEvidence({ seq: anchor.seq, a: first, b: second });
    return { evidence, digest: equivocationDigest(evidence) };
  } catch {
    // A side the builder refuses (malformed prev or seq) is no evidence.
    return undefined;
  }
}

// The window walk for a bounded tail: mirror the verifier's chain checks
// (chain.ts verifyDescriptor) over consecutive lines in the window and try
// the detector anchored at every seq-regress or prev-mismatch break. The
// first chained line is the baseline — its predecessor is outside the window,
// so its own prev is unchecked. After a break with no competing successor
// (a plain tamper), the walk resynchronises on the broken line and keeps
// scanning, so a later fork in the same window is still found; a seq-gap
// resynchronises the same way. An unparseable or malformed line resets both
// the seq and the prev pairing (lastSeq and prevHash): the next chained
// line re-anchors as a fresh baseline, its own prev unchecked, instead of
// being paired against stale state from before the break — updating only
// prevHash would poison that pairing with the malformed line's hash while
// keeping the old seq. A zero-length gap marker (readAuditTailLines'
// dropped-line marker; a real empty physical line reads the same) resets
// pairing the same way and additionally anchors at the first post-gap
// chained line, so competing successors straddling a dropped line are
// still detected without threading prev across the seam. `lines` must
// already be bounded by the caller (readAuditTailLines caps it); this walk
// hashes each chained line once.
function detectEquivocationInWindow(lines: readonly Uint8Array[]): EquivocationDetection | undefined {
  let lastSeq: number | undefined;
  let prevHash = "";
  let anchorNextChained = false;
  for (let i = 0; i !== lines.length; i += 1) {
    const bytes = lines[i];
    if (bytes === undefined) {
      continue;
    }
    if (bytes.length === 0) {
      lastSeq = undefined;
      prevHash = "";
      anchorNextChained = true;
      continue;
    }
    const chained = chainedOf(bytes);
    if (chained === undefined) {
      lastSeq = undefined;
      prevHash = "";
      anchorNextChained = false;
      continue;
    }
    const lineHash = sha256Hex(bytes);
    if (anchorNextChained) {
      anchorNextChained = false;
      const detection = detectEquivocationAt(lines, i);
      if (detection !== undefined) {
        return detection;
      }
    } else if (lastSeq !== undefined) {
      const expectedSeq = lastSeq + 1;
      const isSeqRegress = chained.seq !== expectedSeq && !(chained.seq > lastSeq);
      const isPrevMismatch = chained.seq === expectedSeq && chained.prev !== prevHash;
      if (isSeqRegress || isPrevMismatch) {
        const detection = detectEquivocationAt(lines, i);
        if (detection !== undefined) {
          return detection;
        }
      }
    }
    lastSeq = chained.seq;
    prevHash = lineHash;
  }
  return undefined;
}

// The daemon cadence source's read: only the bounded tail window of one
// session's audit file, never a whole-file scan per tick. Undefined (no
// evidence) for an absent or unreadable file and for a clean window. Never
// throws.
export function detectEquivocationInAuditTail(file: string): EquivocationDetection | undefined {
  const lines = readAuditTailLines(file, EQUIVOCATION_TAIL_MAX_LINES, EQUIVOCATION_TAIL_MAX_BYTES);
  return lines === undefined ? undefined : detectEquivocationInWindow(lines);
}
