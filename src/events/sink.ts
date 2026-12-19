// The outbound sink port of the events fabric (Realm 20, E19). A sink takes the draft of one event and makes it durable
// where the fabric can read it. Realm ships one implementation, the append-only JSONL spool (src/events/spool.ts); the port
// exists so the emitter depends on a seam and a test can inject a failing or recording sink. A sink never throws: a failure
// is the returned value, and the emitter counts it and goes on, so an event can never fail a tool call.

import type { EventDraft, EventEnvelope } from "./envelope.js";

// Why a delivery failed, in a closed vocabulary (no raw runtime text enters a counter, a log line or an event):
//   dir       the events directory could not be created or is not a directory
//   lock      the sequence lock could not be taken in its bound
//   seq       the persisted sequence state could not be written
//   capacity  the sequence state already tracks its maximum number of sessions
//   build     the draft was malformed and no envelope could be built
//   write     the line could not be appended (open, write, rotate or close failed)
export type SinkFailure = "dir" | "lock" | "seq" | "capacity" | "build" | "write";

export type SinkResult =
  | { readonly ok: true; readonly envelope: EventEnvelope }
  | { readonly ok: false; readonly category: SinkFailure };

export interface EventSink {
  // Assigns the draft its sequence number and id, and makes the envelope durable. Synchronous and bounded.
  deliver(draft: EventDraft): SinkResult;
}
