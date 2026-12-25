/* SPDX-License-Identifier: AGPL-3.0-only */
// Node starts its inspector when it receives SIGUSR1, and whoever connects to it runs code in
// that process. A confined agent is the same user as the unconfined Realm host processes, so
// on a kernel that cannot scope signals (Landlock ABI below 6) it can signal them. A listener
// of our own replaces Node's handler, so the signal does nothing. Every long-lived Realm host
// entry calls this first.

function ignore(): void {
  // Deliberately empty: the listener's presence is what keeps the inspector closed.
}

/** Installs a SIGUSR1 listener so Node never opens its inspector on that signal. Safe to call twice. */
export function refuseInspectorSignal(): void {
  if (!process.listeners("SIGUSR1").includes(ignore)) {
    process.on("SIGUSR1", ignore);
  }
}
