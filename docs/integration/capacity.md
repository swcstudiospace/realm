# Capacity: whether a machine can exist before asking

The versioned capacity record is `capacity.json` in this directory,
measured on this host with the drill
(`src/quotas/capacity.ts`, `measureCapacity`). The sustainable
machine count is the minimum over the bounded resources, and the
binding resource is named in the record (`bindingResource`).

## Reading it

- `sustainableMachines`: whole concurrent machines this host
  sustains. When a planner (Ultrathink compiling a graph with
  desktop nodes, Swarm dispatching a desktop lane) wants a machine,
  it compares its live-machine count against this number first.
- `headrooms[]`: per resource, `total`, `free`, `perMachine` and
  `sustainable`. `free` is measured (statfs for disk, the OS for
  RAM, idle cores for CPU); it can be stale — the record states
  `measuredAtMs` and the check function in `checkAdmission` decides
  against live machine counts at the instant of asking.
- `perMachine.provenance`: the provenance rule (D83-1). The
  checked-in record shows `"checkpoint-committed"` for both disk
  and RAM. Disk is 0 bytes here because no committed checkpoints
  exist on this host to measure; RAM is the plan value (2 GiB per
  machine, labelled plan, not a measurement). When the host state
  accumulates committed checkpoints the next drill replaces the
  disk number with a real mean.
- `diskGrowthBytesPerDay`: null — unmeasured. A steady-state growth
  curve needs a window of records; the field stays null until
  measured rather than guessing a rate.

## Refusals

When capacity is exhausted, admission refuses with the structured
refusal (Phase 79 shape): `{state: "refused", code: "POLICY_DENIED",
retryable: false, reason: "capacity exhausted: [n] machines
sustain; binding [resource] (version 1)"}`. A planner reads the
reason to decide whether to wait, free a machine (let the reaper
reap orphans) or shrink the wave — never a bare string.

## Reaping

Orphaned volumes/snapshots whose sessions are gone (the machine
FSM's orphaned-reaped verdict) are reaped by `reapOrphans`
(`src/quotas/reaping.ts`) under a grace window, inheriting the
quotas system's eviction holds. Younger orphans survive, older
ones reap, and every decision is audit-recorded. Orphans feed the
reaper from inventory minus paired realm snapshot ids
(`pairs.jsonl` from Phase 81) — paired or session-owned snapshots
are never orphans.

## The numbers (2026-12-04)

8 CPUs (all idle at measure time), 33.65 GB RAM (20.76 GB free),
9.10 GB disk headroom on the state directory. Binding: CPU,
sustainable 8 machines. Disk per machine 0 bytes (no committed
checkpoints measured), RAM 2 GiB per machine (plan value).
Image-measured per-machine cost (desktop steady-state disk/RAM
under the real image) is the live half; the hermetic record
improves as committed history accumulates.
