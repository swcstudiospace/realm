// Dormant-load proof types (dual-host Step 4, n2 Unit U3, SPE-42342).
//
// The Omp dormant load path is machine-free by construction: the static
// import closure of the extension entry (src/omp/extension.ts) carries no
// machine edge, so loading that path can never reach a machine, start one,
// or invoke an adapter. `machineLatencyMs` is therefore the literal 0 —
// there is no machine work whose latency could be measured, and the proof
// asserts zero by construction rather than by timing. `attachServed` is
// true only when the real daemon attach edge is present in the closure:
// dormancy requires that attach path and zero machine edges together.

export interface DormantLoadProof {
  // Every machine edge (`src/machine/` or `src/autonogrammer/`) found in
  // the import closure. Empty on a successful proof; a non-empty set is a
  // refusal, never a proof, so a returned proof always carries [].
  readonly machineImports: string[];
  // Always the literal 0: no import and no adapter invocation exist on
  // this path, so no machine latency can accrue.
  readonly machineLatencyMs: 0;
  // True only when the closure contains the daemon attach import
  // (src/host/attach); a missing attach edge fails closed instead.
  readonly attachServed: true;
}
