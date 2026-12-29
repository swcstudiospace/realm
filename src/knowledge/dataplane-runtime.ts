// The live half of the substrate data plane for one session: exec steering, policy epoch rollout, egress tickets and
// supervised services (CF-REALM-02, 03, 04, 06). The dispatcher runs writes and execs through it, the control method
// `dataplane` reaches it, and a timer keeps the sandbox in step with what substrate records. Built only when the
// operator opted in (SubstrateConfig.dataplane).

import { makeRealmError } from "../core/errors.js";
import { ConfinementRollout } from "./confinement-rollout.js";
import { openStateFile, type DataplanePorts } from "./dataplane-ports.js";
import { ExecSteering, type ExecOp } from "./exec-steering.js";
import { ServiceSupervisor, type ServiceDeclaration } from "./service-supervisor.js";

export const DATAPLANE_TICK_MS = 5_000;

export type DataplaneRequest =
  | { readonly op: "exec-list" }
  | { readonly op: ExecOp; readonly execId: string; readonly seq: number }
  | { readonly op: "service-list" }
  | ({ readonly op: "service-declare" } & ServiceDeclaration)
  | { readonly op: "service-stop"; readonly name: string };

export interface DataplaneRuntime {
  // Runs one exec: refused when the confinement in force does not admit it, steerable while it runs.
  exec<T extends { readonly exitCode: number }>(workload: readonly string[], run: (workload: readonly string[]) => Promise<T>): Promise<T>;
  // Runs one workspace write, counted so an epoch drains before it applies.
  write<T>(relPath: string, run: () => Promise<T>): Promise<T>;
  // Runs one host-side change of the repository: refused while writes are, counted like one. `rewrite` admits the
  // workspace files it is about to change, listed only when the confinement restricts paths.
  mutate<T>(run: (rewrite: (changes: () => Promise<readonly string[]>) => Promise<void>) => Promise<T>): Promise<T>;
  control(request: DataplaneRequest): Promise<unknown>;
  // The session's state changed.
  stateChanged(from: string, to: string): void;
  // One round of every feature. A feature substrate cannot answer for is tried again on the next one.
  tick(): Promise<void>;
  start(): void;
  close(): Promise<void>;
}

export interface DataplaneRuntimeOptions extends DataplanePorts {
  readonly stateDir: string;
  // Told what a round could not do. It must not throw.
  readonly onError?: (error: unknown) => void;
}

export function createDataplaneRuntime(options: DataplaneRuntimeOptions): DataplaneRuntime {
  const file = openStateFile(options.stateDir, options.sessionId);
  // A closed runtime touches neither the sandbox nor substrate again: the next one owns the state file.
  let closed = false;
  // Every feature acts only on an active session, so a round under way when the runtime closes does nothing further.
  const ports: DataplanePorts = {
    ...options,
    state: () => (closed ? "closed" : options.state()),
    // A guaranteed sink for swallowed settle/round failures even when the caller wired none.
    onError: options.onError ?? ((error: unknown) => console.error(error)),
  };
  const execs = new ExecSteering(ports);
  const confinement = new ConfinementRollout(ports, file);
  const services = new ServiceSupervisor(ports, file, (argv) => confinement.admitCommand(argv));
  let inFlight = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking: Promise<void> | undefined;
  // Session state changes not yet told to substrate, oldest first.
  const transitions: { readonly from: string; readonly to: string }[] = [{ from: "unbound", to: options.state() }];

  async function reportState(): Promise<void> {
    for (let next = transitions[0]; next !== undefined; next = transitions[0]) {
      await options.client.emit(options.sessionId, "note", "session state", { action: "realm.session.state", ...next });
      transitions.shift();
    }
  }

  async function round(): Promise<void> {
    for (const step of [reportState, () => execs.reconcile(), () => confinement.epochs(inFlight), () => confinement.egress(), () => services.tick()]) {
      try {
        await step();
      } catch (error: unknown) {
        options.onError?.(error);
      }
    }
  }

  function tick(): Promise<void> {
    if (closed) {
      return Promise.resolve();
    }
    ticking ??= round().finally(() => {
      ticking = undefined;
    });
    return ticking;
  }

  async function counted<T>(run: () => Promise<T>): Promise<T> {
    inFlight += 1;
    try {
      return await run();
    } finally {
      inFlight -= 1;
    }
  }

  return {
    exec: async (workload, run) => {
      await confinement.admitCommand(workload);
      return counted(() => execs.run(workload, run));
    },
    write: async (relPath, run) => {
      confinement.admit();
      confinement.admitPath(relPath);
      return counted(run);
    },
    mutate: async (run) => {
      confinement.admit();
      return counted(() => run((changes) => confinement.admitRewrite(changes)));
    },
    async control(request) {
      switch (request.op) {
        case "exec-list":
          return { execs: execs.list() };
        case "exec-pause":
        case "exec-resume":
        case "exec-stop":
          return execs.directive(request.op, request.execId, request.seq);
        case "service-list":
          return { services: await services.list() };
        case "service-declare":
          await reportState();
          return services.declare(request);
        case "service-stop":
          return { services: await services.stop(request.name) };
        default:
          throw makeRealmError("SCHEMA_INVALID");
      }
    },
    stateChanged(from, to) {
      transitions.push({ from, to });
      if (to === "active") {
        confinement.sandboxRecreated();
      }
      void tick();
    },
    tick,
    start() {
      timer ??= setInterval(() => void tick(), DATAPLANE_TICK_MS);
      timer.unref();
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      await ticking;
      try {
        await reportState();
      } catch (error: unknown) {
        options.onError?.(error);
      }
    },
  };
}
