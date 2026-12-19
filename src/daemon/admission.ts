// Aggregate admission ledger of the daemon (Phase 18, MULTI-06, contract C7). The daemon is the single owner of the count of
// concurrent sessions: the driver never counts. A session holds a slot from its synchronous reservation until either its
// container removal is proven or no container was ever created for it. The committed set is the union, by session id, of the
// persisted record ids (read through recordedIds at every call), the in-flight reservations and the ids whose removal is not
// yet proven. Every method is synchronous and performs no I/O.

import { makeRealmError, RealmError } from "../core/errors.js";

export interface AdmissionLedgerOptions {
  readonly maxSessions: number;
  readonly recordedIds: () => readonly string[];
  // Realm 20 E7: called when a distinct id meets the bound. It frees one warm sandbox slot (which recordedIds counts) and
  // returns true, or returns false when none is left to free. Only then is the request refused for capacity. It never
  // changes maxSessions: warm and bound sandboxes share the one bound.
  readonly evictWarm?: (claimantId: string) => boolean;
}

// A POLICY_DENIED refusal that names the counts. The code, retryable and reason
// come unchanged from the catalogue entry; the counts ride on the message and on
// the detail field, so the catalogue reason stays the single source of the reason
// text and the detail can cross the control socket to the operator (seams.ts).
class AdmissionRefusedError extends RealmError {
  // The counts naming, parenthesised, generated from the numbers only.
  readonly detail: string;

  constructor(activeCount: number, maxSessions: number) {
    super("POLICY_DENIED");
    this.detail = `(${String(activeCount)} of ${String(maxSessions)} sandboxes active)`;
    this.message = `${this.reason} ${this.detail}`;
  }
}

export class AdmissionLedger {
  readonly #maxSessions: number;
  readonly #recordedIds: () => readonly string[];
  readonly #evictWarm: ((claimantId: string) => boolean) | undefined;
  // In-flight and live reservations: a session that has a slot but no proven removal and no record of its own yet.
  readonly #reserved = new Set<string>();
  // Ids whose container removal failed: the container may still exist, so the slot stays held.
  readonly #unproven = new Set<string>();

  constructor(options: AdmissionLedgerOptions) {
    if (!Number.isInteger(options.maxSessions) || options.maxSessions < 1) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.#maxSessions = options.maxSessions;
    this.#recordedIds = options.recordedIds;
    this.#evictWarm = options.evictWarm;
  }

  // Reserves a slot for the session. An id already committed is admitted without change. A distinct id at the bound is refused
  // with POLICY_DENIED before anything is recorded, and the refusal message names the active count against the bound.
  reserve(sessionId: string): void {
    let recorded = new Set(this.#recordedIds());
    if (recorded.has(sessionId) || this.#reserved.has(sessionId) || this.#unproven.has(sessionId)) {
      return;
    }
    let count = this.#countIn(recorded);
    if (count >= this.#maxSessions && this.#evictWarm?.(sessionId) === true) {
      recorded = new Set(this.#recordedIds());
      count = this.#countIn(recorded);
    }
    if (count >= this.#maxSessions) {
      throw new AdmissionRefusedError(count, this.#maxSessions);
    }
    this.#reserved.add(sessionId);
  }

  // Keeps the session's slot after a failed removal or a failed start. An id that is already unproven is a no-op.
  markUnproven(sessionId: string): void {
    if (this.#unproven.has(sessionId)) {
      return;
    }
    this.#reserved.delete(sessionId);
    this.#unproven.add(sessionId);
  }

  // Frees the session's reservation and unproven mark. The caller invokes it only after the container removal is proven, or when
  // no container was created for the id. A persisted record keeps its id committed until the record itself is deleted.
  release(sessionId: string): void {
    this.#reserved.delete(sessionId);
    this.#unproven.delete(sessionId);
  }

  committedCount(): number {
    return this.#countIn(new Set(this.#recordedIds()));
  }

  // The number of in-flight and live reservations: the size of the reserved set. The daemon arms its stop only when none is held.
  reservedCount(): number {
    return this.#reserved.size;
  }

  isCommitted(sessionId: string): boolean {
    return this.#recordedIds().includes(sessionId) || this.#reserved.has(sessionId) || this.#unproven.has(sessionId);
  }

  // The size of the committed set, given one snapshot of the recorded ids.
  #countIn(recorded: ReadonlySet<string>): number {
    let count = recorded.size;
    for (const id of this.#reserved) {
      if (!recorded.has(id)) {
        count += 1;
      }
    }
    for (const id of this.#unproven) {
      if (!recorded.has(id) && !this.#reserved.has(id)) {
        count += 1;
      }
    }
    return count;
  }
}
