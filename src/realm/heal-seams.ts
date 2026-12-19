// The heal seams of a session that is held by the daemon (Realm 20 E12). The doctor's heal loop (src/doctor/heal.ts) repairs only
// through the seams its caller wires; the daemon's health monitor runs it through the session's own dispatcher, which wired none, so
// a burn from a session in error left the loop nothing to do and the attempt was spent for nothing. This module wires the two that
// make sense inside the daemon:
//
//   preDiagnose     the workspace binding finding (as the loop's default) and an attach-refusal finding when the session is in error,
//                   so the loop sees the state the monitor is burning on;
//   restartSession  the controller's own start: it re-ups a session in error against its recorded workspace through the same create
//                   path an up takes, and refuses with the code the session settled on when it is still in error afterwards.
//
// The daemon cannot ensure itself and holds its binding already, so ensureDaemon and attachWorkspace stay absent: a repair that does
// not apply to a held session is reported unsupported, never claimed.

import { ERROR_CODES, makeRealmError, type ErrorCode } from "../core/errors.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { workspaceBindingFinding, type HealFinding } from "../doctor/heal.js";

// The slice of the lifecycle controller the seams use.
interface HealableController {
  snapshot(): StateSnapshot;
  start(): Promise<StateSnapshot>;
}

function catalogueCodeOf(reason: string): ErrorCode | undefined {
  return ERROR_CODES.find((code) => code === reason);
}

// The seams of one held session, for the options of runHeal.
export function sessionHealSeams(input: {
  readonly controller: HealableController;
  readonly stateDir: string;
  readonly workspace: string;
}): { readonly preDiagnose: () => Promise<readonly HealFinding[]>; readonly restartSession: () => Promise<void> } {
  const { controller } = input;
  return {
    preDiagnose: (): Promise<readonly HealFinding[]> => {
      const snapshot = controller.snapshot();
      const attach: HealFinding =
        snapshot.state === "error"
          ? { id: "attach-refusal", status: "fail", detail: catalogueCodeOf(snapshot.reason) ?? "session in error" }
          : { id: "attach-refusal", status: "pass", detail: "session is not in error" };
      return Promise.resolve([workspaceBindingFinding(input.stateDir, input.workspace), attach]);
    },
    restartSession: async (): Promise<void> => {
      const snapshot = await controller.start();
      if (snapshot.state === "error") {
        throw makeRealmError(catalogueCodeOf(snapshot.reason) ?? "REALM_NOT_ACTIVE");
      }
    },
  };
}
