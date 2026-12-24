// The shared state-wait helpers of the tool dispatcher (D-89, D-91): exec, write, edit and git
// all wait out the connecting state the same way and refuse outside active with the same codes.
// Kept in their own module so src/tools/git.ts runs the identical stages without a cycle back
// into the dispatcher.

import type { EventBus } from "../core/events.js";
import type { ErrorCode } from "../core/errors.js";
import type { State } from "../core/states.js";

// The refusal a state-gated call receives outside active. Only connecting waits, so the other
// non-active states return at once.
export function execRefusalCode(state: Exclude<State, "active">): ErrorCode {
  switch (state) {
    case "unbound":
      return "REALM_UNBOUND";
    case "stopping":
      return "REALM_STOPPING";
    case "connecting":
    case "error":
      return "REALM_NOT_ACTIVE";
  }
}

// Resolves when the state leaves connecting, or when toolQueueMs has passed, whichever comes
// first (D-91). Either outcome clears the timer and removes the listener (C-2, D-105).
export function waitLeavingConnecting(events: EventBus, toolQueueMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, toolQueueMs);
    const unsubscribe = events.subscribe((event) => {
      if (event.type === "state.transition" && event.from === "connecting") {
        finish();
      }
    });
    function finish(): void {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    }
  });
}
