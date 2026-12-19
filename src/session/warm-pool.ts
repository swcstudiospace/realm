// The warm sandbox pool (Realm 20, E7, SPE-51404). The pool keeps up to `warmPool.size` cap-counted warm slots ready so
// that binding a session claims a slot that is already proven instead of starting from nothing.
//
// What this pool is, and is not. It is a readiness-evidence pool, not a pool of pre-started sandboxes: it gives a claimant no
// start-latency benefit beyond skipping one platform probe, it has no wait queue at the cap (a request at the cap evicts a slot
// or is refused at once), and no cold-versus-warm timing is measured. The age of a slot is wall-clock time persisted in its
// file, so it is validated rather than trusted: a slot dated in the future beyond a small skew, or ready before it was
// created, is never offered, and the size policy is enforced on every replenishment and claim, not only at start.
//
// What a warm slot is, and what it is not. The compute driver mounts a sandbox's workspace at create: the sandbox name
// realm-<sessionId>, its scratch volume, its workspace registry entry and its seccomp and secret material are all keyed by
// one session id, and no driver verb rebinds a workspace into a container that already exists. A pre-created sandbox could
// therefore serve only the one session id it was created for, so the pool pre-creates no container. A slot is the part of a
// cold bind that does not depend on the workspace: a durable, cap-counted record (`<stateDir>/warm/w<12 hex>.json`) that the
// container platform probed ready at fill time for the configured digest-pinned image. It holds no workspace, no pin, no
// token and no path, so nothing from the warm period can leak into a claimant. A claim consumes the slot exactly once (an
// atomic rename of its file) and hands its cap slot and its readiness evidence to the claimant's normal bind, which still
// pins the claimant's workspace, builds its own handle and mints its own capability token. A driver verb that rebinds a
// workspace would let slots carry containers later; the claim contract below would not change.
//
// The cap. The pool owns no cap of its own: the daemon's AdmissionLedger counts the slot ids this module lists beside the
// session records, so warm and bound sandboxes together can never exceed MAX_CONCURRENT_SESSIONS. The pool fills only while
// the ledger has free capacity (re-checked synchronously before each write), and a bound request at the cap evicts a slot
// (evictOne) before it is refused. The cap value is read, never set, here.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WarmPoolPolicy } from "../contract/validate.js";
import { RealmError, makeRealmError, type ErrorCode } from "../core/errors.js";
import { sleep, withTimeout } from "../core/timeout.js";
import { errnoOf } from "../fs/canonicalize.js";
import { warmPoolDirOf } from "./paths.js";

// The warm-slot record schema version.
const SLOT_SCHEMA = 1;
const SLOT_FILE = /^(w[0-9a-f]{12})\.json$/;
// A file the pool left mid-operation: a slot being written, or one taken and not yet removed. Both are swept at adopt.
const LEFTOVER_FILE = /^w[0-9a-f]{12}\.(?:tmp|taken)-[0-9a-f]{8}$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

// The readiness probe at fill time runs under this bound.
const WARM_PROBE_TIMEOUT_MS = 10_000;
// One replenishment gives up after this many consecutive failed fills; the next tick tries again.
const WARM_FILL_ATTEMPTS = 3;
// The wait before the n-th retry is n times this, in milliseconds.
const WARM_FILL_BACKOFF_MS = 500;
// The default replenishment cadence.
const WARM_TICK_MS = 15_000;
// A slot's readiness time may lead the daemon's clock by this much (jitter between two processes) and still count as fresh,
// at age 0. A slot dated further ahead is a stepped-back clock or a forged file: it proves nothing and is reaped. A claimed
// slot's evidence can therefore be up to maxAgeMs plus this skew old, measured from the writer's clock.
const WARM_FUTURE_SKEW_MS = 30_000;

// Why a slot left the pool without being claimed.
export type WarmEvictReason = "capacity" | "expired" | "image-changed" | "resized" | "malformed" | "disabled";

// What the pool reports to its observer (the daemon turns each into one log line and one metric).
export type WarmPoolEvent =
  | { readonly kind: "fill"; readonly slotId: string }
  | { readonly kind: "fill-failure"; readonly code: ErrorCode }
  | { readonly kind: "claim"; readonly slotId: string; readonly ageMs: number }
  | { readonly kind: "evict"; readonly slotId: string; readonly reason: WarmEvictReason }
  | { readonly kind: "adopt"; readonly adopted: number; readonly reaped: number }
  | { readonly kind: "cleanup-failed"; readonly slotId: string; readonly code: ErrorCode };

// The audit hooks of one claim or eviction attempt. begin runs before the slot is consumed (a throw aborts the attempt and
// consumes nothing); end runs exactly once after every begin: "ok" when the slot was consumed, a catalogue code when the
// attempt lost the slot to a concurrent consumer.
export interface WarmAuditHooks {
  readonly begin: (slotId: string) => void;
  readonly end: (slotId: string, outcome: "ok" | ErrorCode) => void;
}

export interface WarmSlot {
  readonly slotId: string;
  readonly createdAtMs: number;
  readonly readyAtMs: number;
  // The digest-pinned image the platform was probed for.
  readonly image: string;
}

// What a claim returns: the slot's readiness evidence, for the claimant's bind and for the audit join.
export interface WarmClaim {
  readonly slotId: string;
  readonly readyAtMs: number;
  readonly ageMs: number;
}

export interface WarmFillReport {
  readonly filled: number;
  readonly failed: boolean;
}

export interface WarmPoolStatus {
  readonly size: number;
  readonly maxAgeMs: number;
  // Every slot file, corrupt ones included.
  readonly count: number;
  readonly malformed: number;
  readonly expired: number;
  readonly oldestAgeMs: number | null;
}

// The timer seam: runs fn every ms and returns the cancel. Tests inject a manual one.
export type WarmTimer = (fn: () => void, ms: number) => () => void;

export interface WarmPoolOptions {
  readonly stateDir: string;
  // The configured digest-pinned image reference a slot is probed for.
  readonly image: string;
  // The daemon's session cap. The daemon passes MAX_CONCURRENT_SESSIONS; the pool never sets it.
  readonly maxSessions: number;
  readonly policy: () => WarmPoolPolicy;
  // The number of committed sandboxes (bound, reserved, unproven and warm) in the daemon's one ledger.
  readonly committed: () => number;
  // The platform readiness probe: undefined when the platform is ready, else the catalogue code of what is wrong.
  readonly probe: () => Promise<ErrorCode | undefined>;
  readonly now: () => number;
  readonly newSlotId?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timer?: WarmTimer;
  readonly observe?: (event: WarmPoolEvent) => void;
}

type SlotRead =
  | { readonly status: "ok"; readonly slot: WarmSlot }
  | { readonly status: "absent" }
  | { readonly status: "malformed" };

function defaultSlotId(): string {
  return `w${randomBytes(6).toString("hex")}`;
}

function defaultTimer(fn: () => void, ms: number): () => void {
  const handle = setInterval(fn, ms);
  handle.unref();
  return () => {
    clearInterval(handle);
  };
}

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "CLEANUP_FAILED";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSlot(dir: string, slotId: string): SlotRead {
  let text: string;
  try {
    text = readFileSync(join(dir, `${slotId}.json`), "utf8");
  } catch (error: unknown) {
    return errnoOf(error) === "ENOENT" ? { status: "absent" } : { status: "malformed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "malformed" };
  }
  if (!isRecord(parsed) || parsed["schema"] !== SLOT_SCHEMA || parsed["slotId"] !== slotId) {
    return { status: "malformed" };
  }
  const createdAtMs = parsed["createdAtMs"];
  const readyAtMs = parsed["readyAtMs"];
  const image = parsed["image"];
  if (typeof createdAtMs !== "number" || typeof readyAtMs !== "number" || typeof image !== "string") {
    return { status: "malformed" };
  }
  if (!Number.isSafeInteger(createdAtMs) || !Number.isSafeInteger(readyAtMs) || readyAtMs < createdAtMs) {
    return { status: "malformed" };
  }
  return { status: "ok", slot: { slotId, createdAtMs, readyAtMs, image } };
}

// Reads every slot file under the state directory: the valid slots, and the ids of the corrupt ones. A slot that vanishes
// between the listing and the read (a concurrent claim) is in neither. The doctor item reads the pool through this too.
export function scanWarmSlots(stateDir: string): { readonly valid: WarmSlot[]; readonly malformedIds: string[] } {
  const dir = warmPoolDirOf(stateDir);
  const valid: WarmSlot[] = [];
  const malformedIds: string[] = [];
  for (const slotId of listSlotIds(dir)) {
    const read = readSlot(dir, slotId);
    if (read.status === "ok") {
      valid.push(read.slot);
    } else if (read.status === "malformed") {
      malformedIds.push(slotId);
    }
  }
  return { valid, malformedIds };
}

// The ids of the slot files in the directory, sorted. A file is listed by name only.
function listSlotIds(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return [];
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  const ids: string[] = [];
  for (const name of names) {
    const match = SLOT_FILE.exec(name);
    if (match?.[1] !== undefined) {
      ids.push(match[1]);
    }
  }
  return ids.sort();
}

export class WarmPool {
  readonly #options: WarmPoolOptions;
  readonly #dir: string;
  readonly #newSlotId: () => string;
  readonly #sleep: (ms: number) => Promise<void>;
  #inflight: Promise<WarmFillReport> | undefined;
  // Slot files may exist on disk that the ledger must count. Set by a write and by every read of the directory, and cleared
  // when a read finds none: a pool resized to 0 at runtime keeps listing its remaining slots until they are gone, and a pool
  // that is off and holds none never touches the directory. The flag is this process's own view: slot files another process
  // writes into the same state directory while this pool is off and holds none are not counted until a read sets it (the
  // daemon is the one writer of `<stateDir>/warm`, and the next start's adopt reaps any such file).
  #held = false;
  #stopTimer: (() => void) | undefined;

  constructor(options: WarmPoolOptions) {
    if (!Number.isInteger(options.maxSessions) || options.maxSessions < 1) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.#options = options;
    this.#dir = warmPoolDirOf(options.stateDir);
    this.#newSlotId = options.newSlotId ?? defaultSlotId;
    this.#sleep = options.sleep ?? sleep;
  }

  // The ids of the slot files, sorted. Synchronous and cheap: the daemon's ledger calls it on every reservation. A file is
  // listed by name only, so a corrupt slot still counts against the cap until it is reaped. A disabled pool (size 0) that holds
  // no slot (startup adopt removed them) lists nothing and never touches the directory: an unreadable warm directory cannot
  // fail the admissions of a daemon that runs no pool. A pool disabled at runtime still lists the slots it holds, so they stay
  // counted against the cap until they are removed.
  slotIds(): string[] {
    if (!this.#active()) {
      return [];
    }
    const ids = listSlotIds(this.#dir);
    this.#held = ids.length > 0;
    return ids;
  }

  count(): number {
    return this.slotIds().length;
  }

  // Claims one slot for a bound session, exactly once. Only a slot that is not expired and was probed for the current image
  // is offered, freshest first; the consumption is an atomic rename of the slot's file, so two concurrent claimants (in this
  // process or another) never take the same slot: the loser moves on to the next slot or returns undefined (a cold bind).
  claim(hooks?: WarmAuditHooks): WarmClaim | undefined {
    if (this.#disabled()) {
      this.#retire();
      return undefined;
    }
    const nowMs = this.#options.now();
    this.#reapInvalid(nowMs);
    this.#trimExcess(nowMs);
    const offered = this.#usableByFreshness(nowMs);
    for (const slot of offered) {
      if (this.#consume(slot.slotId, hooks)) {
        const ageMs = Math.max(0, nowMs - slot.readyAtMs);
        this.#observe({ kind: "claim", slotId: slot.slotId, ageMs });
        return { slotId: slot.slotId, readyAtMs: slot.readyAtMs, ageMs };
      }
    }
    return undefined;
  }

  // Frees one cap slot for a bound request that would otherwise be refused for capacity: a corrupt or expired slot first (it
  // holds a cap slot and proves nothing), else the oldest. Returns the slot id it removed, or undefined when the pool is
  // empty. This is the one eviction path of a bound request; the cap value is untouched.
  evictOne(hooks?: WarmAuditHooks): string | undefined {
    if (!this.#active()) {
      return undefined;
    }
    const reaped = this.#reapInvalid(this.#options.now(), hooks);
    const first = reaped[0];
    if (first !== undefined) {
      return first;
    }
    const oldest = this.#readAll().valid.sort((a, b) => a.readyAtMs - b.readyAtMs)[0];
    if (oldest === undefined) {
      return undefined;
    }
    if (this.#consume(oldest.slotId, hooks)) {
      this.#observe({ kind: "evict", slotId: oldest.slotId, reason: "capacity" });
      return oldest.slotId;
    }
    // Another consumer took that slot first; look again, which ends when the pool is empty.
    return this.evictOne(hooks);
  }

  // Startup: sweeps what a crash left mid-operation, reaps what cannot be trusted (corrupt, expired, for another image) and
  // what the policy no longer asks for (a smaller or disabled pool), and keeps the rest. Slots hold no container, so a
  // restart can strand none; nothing here talks to the platform.
  adopt(): { readonly adopted: number; readonly reaped: number } {
    this.#sweepLeftovers();
    let reaped = this.#reapInvalid(this.#options.now()).length;
    const trim = this.#trimExcess(this.#options.now());
    const adopted = trim.kept;
    reaped += trim.trimmed;
    // A start that finds no slot reports nothing: a daemon with the pool off adds no line to its log.
    if (adopted > 0 || reaped > 0) {
      this.#observe({ kind: "adopt", adopted, reaped });
    }
    return { adopted, reaped };
  }

  status(): WarmPoolStatus {
    const nowMs = this.#options.now();
    const policy = this.#options.policy();
    const read = this.#readAll();
    const ages = read.valid.map((slot) => Math.max(0, nowMs - slot.readyAtMs));
    return {
      size: policy.size,
      maxAgeMs: policy.maxAgeMs,
      count: read.valid.length + read.malformedIds.length,
      malformed: read.malformedIds.length,
      expired: read.valid.filter((slot) => !this.#usable(slot, nowMs)).length,
      oldestAgeMs: ages.length === 0 ? null : Math.max(...ages),
    };
  }

  // Fills the pool to its target inside the cap, single-flight. Expired slots are rotated out first. A failed readiness probe
  // is retried with a growing wait up to WARM_FILL_ATTEMPTS times in a row, then the run ends and the next tick tries again;
  // each failure is reported to the observer, never swallowed.
  replenish(): Promise<WarmFillReport> {
    if (this.#inflight === undefined) {
      this.#inflight = this.#replenish().finally(() => {
        this.#inflight = undefined;
      });
    }
    return this.#inflight;
  }

  // A detached replenishment: its failure is reported to the observer, so a caller that does not await it loses nothing.
  kick(): void {
    this.replenish().catch((error: unknown) => {
      this.#observe({ kind: "fill-failure", code: codeOf(error) });
    });
  }

  // Starts the periodic replenishment and one immediate run. A second start is a no-op.
  start(intervalMs: number = WARM_TICK_MS): void {
    if (this.#stopTimer !== undefined) {
      return;
    }
    const timer = this.#options.timer ?? defaultTimer;
    this.#stopTimer = timer(() => {
      this.kick();
    }, intervalMs);
    this.kick();
  }

  stop(): void {
    this.#stopTimer?.();
    this.#stopTimer = undefined;
  }

  async #replenish(): Promise<WarmFillReport> {
    if (this.#disabled()) {
      this.#retire();
      return { filled: 0, failed: false };
    }
    this.#reapInvalid(this.#options.now());
    this.#trimExcess(this.#options.now());
    let filled = 0;
    let failures = 0;
    while (this.#wanted() > 0) {
      const code = await this.#probeReady();
      if (code !== undefined) {
        failures += 1;
        this.#observe({ kind: "fill-failure", code });
        if (failures >= WARM_FILL_ATTEMPTS) {
          return { filled, failed: true };
        }
        await this.#sleep(WARM_FILL_BACKOFF_MS * failures);
        continue;
      }
      // No await between this re-check and the write: a bound request that reserved during the probe is counted, so the
      // pool never takes the slot that request needs and never pushes the ledger past the cap.
      if (this.#wanted() <= 0) {
        break;
      }
      this.#held = true;
      this.#write();
      filled += 1;
      failures = 0;
    }
    return { filled, failed: false };
  }

  // How many slots to add now: bounded by the policy size and by the ledger's free capacity.
  #wanted(): number {
    const room = this.#options.maxSessions - this.#options.committed();
    return Math.min(this.#options.policy().size - this.count(), room);
  }

  async #probeReady(): Promise<ErrorCode | undefined> {
    try {
      return await withTimeout(this.#options.probe(), WARM_PROBE_TIMEOUT_MS, "TOOL_TIMEOUT");
    } catch (error: unknown) {
      return codeOf(error);
    }
  }

  #write(): void {
    const nowMs = this.#options.now();
    const slotId = this.#newSlotId();
    if (!SLOT_FILE.test(`${slotId}.json`)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    mkdirSync(this.#dir, { recursive: true, mode: DIR_MODE });
    const slot = { schema: SLOT_SCHEMA, slotId, createdAtMs: nowMs, readyAtMs: nowMs, image: this.#options.image };
    const temp = join(this.#dir, `${slotId}.tmp-${randomBytes(4).toString("hex")}`);
    writeFileSync(temp, `${JSON.stringify(slot)}\n`, { flag: "wx", mode: FILE_MODE });
    renameSync(temp, this.#file(slotId));
    this.#observe({ kind: "fill", slotId });
  }

  #file(slotId: string): string {
    return join(this.#dir, `${slotId}.json`);
  }

  // The pool is off: no slot is offered, and none is filled.
  #disabled(): boolean {
    return this.#options.policy().size === 0;
  }

  // The pool may hold slot files the ledger must count: it is on, or it is off and has slots left to remove.
  #active(): boolean {
    return !this.#disabled() || this.#held;
  }

  // A disabled pool that still holds slots removes them all; one that holds none reads nothing. The held flag is refreshed
  // from a fresh listing afterwards: the reads inside reap and trim ran before their removals, so they still saw those slots.
  #retire(): void {
    if (!this.#held) {
      return;
    }
    const nowMs = this.#options.now();
    this.#reapInvalid(nowMs);
    this.#trimExcess(nowMs);
    this.#held = listSlotIds(this.#dir).length > 0;
  }

  // A slot for the current image inside its readiness window. A readiness time ahead of the clock by more than the skew is not
  // inside any window: age is never negative evidence, so a future-dated slot cannot stay valid forever.
  #usable(slot: WarmSlot, nowMs: number): boolean {
    const ageMs = nowMs - slot.readyAtMs;
    return slot.image === this.#options.image && ageMs >= -WARM_FUTURE_SKEW_MS && ageMs <= this.#options.policy().maxAgeMs;
  }

  // The readiness time a slot is ranked by: never later than now, so a slot within the skew does not outrank a truly fresh one.
  #freshness(slot: WarmSlot, nowMs: number): number {
    return Math.min(slot.readyAtMs, nowMs);
  }

  // The slots that may be offered (current image, inside the readiness window), freshest first.
  #usableByFreshness(nowMs: number): WarmSlot[] {
    return this.#readAll()
      .valid.filter((slot) => this.#usable(slot, nowMs))
      .sort((a, b) => this.#freshness(b, nowMs) - this.#freshness(a, nowMs));
  }

  // Enforces the policy size on the usable slots that remain: the freshest `size` are kept and the rest are consumed (a
  // smaller or disabled pool). Only usable slots are ranked, so a stale or wrong-image slot never takes a place a usable one
  // needed (reapInvalid removes those). Run at adopt, at every replenishment and at every claim, so a slot count beyond the
  // size, however it came about, does not outlive the next of those.
  #trimExcess(nowMs: number): { readonly kept: number; readonly trimmed: number } {
    const target = this.#options.policy().size;
    const keep = this.#usableByFreshness(nowMs);
    let kept = 0;
    let trimmed = 0;
    for (const [index, slot] of keep.entries()) {
      if (index < target) {
        kept += 1;
      } else if (this.#consume(slot.slotId)) {
        this.#observe({ kind: "evict", slotId: slot.slotId, reason: target === 0 ? "disabled" : "resized" });
        trimmed += 1;
      }
    }
    return { kept, trimmed };
  }

  #readAll(): { readonly valid: WarmSlot[]; readonly malformedIds: string[] } {
    const read = scanWarmSlots(this.#options.stateDir);
    this.#held = read.valid.length + read.malformedIds.length > 0;
    return read;
  }

  // Removes every slot that cannot be trusted: corrupt, for another image, or past its readiness window. Returns the ids it
  // removed, in the order removed.
  #reapInvalid(nowMs: number, hooks?: WarmAuditHooks): string[] {
    const reaped: string[] = [];
    const read = this.#readAll();
    for (const slotId of read.malformedIds) {
      if (this.#consume(slotId, hooks)) {
        this.#observe({ kind: "evict", slotId, reason: "malformed" });
        reaped.push(slotId);
      }
    }
    for (const slot of read.valid) {
      if (this.#usable(slot, nowMs)) {
        continue;
      }
      const reason: WarmEvictReason = slot.image === this.#options.image ? "expired" : "image-changed";
      if (this.#consume(slot.slotId, hooks)) {
        this.#observe({ kind: "evict", slotId: slot.slotId, reason });
        reaped.push(slot.slotId);
      }
    }
    return reaped;
  }

  // Consumes one slot atomically: the rename succeeds for exactly one caller, whose slot it then is. The audit begin line is
  // written before the rename and its end line after it, so every begin is paired.
  #consume(slotId: string, hooks?: WarmAuditHooks): boolean {
    hooks?.begin(slotId);
    const taken = join(this.#dir, `${slotId}.taken-${randomBytes(4).toString("hex")}`);
    try {
      renameSync(this.#file(slotId), taken);
    } catch (error: unknown) {
      if (errnoOf(error) === "ENOENT") {
        hooks?.end(slotId, "LOCK_CONFLICT");
        return false;
      }
      hooks?.end(slotId, "CLEANUP_FAILED");
      throw makeRealmError("CLEANUP_FAILED");
    }
    try {
      rmSync(taken, { force: true });
    } catch {
      // The slot is consumed (its cap slot is free) and the leftover does not match a slot name; the next adopt sweeps it.
      // The failure is reported, not hidden.
      this.#observe({ kind: "cleanup-failed", slotId, code: "CLEANUP_FAILED" });
    }
    hooks?.end(slotId, "ok");
    return true;
  }

  #sweepLeftovers(): void {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch (error: unknown) {
      if (errnoOf(error) === "ENOENT") {
        return;
      }
      throw makeRealmError("SCHEMA_INVALID");
    }
    for (const name of names) {
      if (LEFTOVER_FILE.test(name)) {
        rmSync(join(this.#dir, name), { force: true });
      }
    }
  }

  #observe(event: WarmPoolEvent): void {
    this.#options.observe?.(event);
  }
}
