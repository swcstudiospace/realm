---
quick_id: 261210-lpz
slug: fail-closed-seccomp-confinement-detectio
date: 2026-12-10
mode: quick
status: complete
---

# Quick task: refuse to launch or serve the daemon under seccomp confinement

## Incident (root cause, proven live 2026-12-10)

The realm daemon (PID 3331611, launched 14:39 UTC during the capacity-10 deploy restarts)
inherited a 24-instruction seccomp `USER_NOTIF` filter from its launcher (a supervised
agent exec). The filter forwards every file-mutation syscall (open/openat with write
flags, openat2, creat, rename*, link*, unlink*, truncate) to an external userspace
supervisor. While the supervisor lived, writes were approved and the realm worked; when
it died (~15:03 UTC, and earlier at 13:36 and 14:20–14:25 for prior daemon instances),
every intercepted syscall failed with `ENOSYS`:

- session-record / checkpoint-lock writes → `WRITE_NOT_ATOMIC` (+ `CLEANUP_FAILED` cause,
  because the temp-file unlink fails too) — breakpoint stack: `publishLock → operationError`
- audit appends → `AUDIT_WRITE_FAILED`
- the daemon's `openshell` CLI children inherit the filter → probe writes fail →
  `OPENSHELL_GATEWAY_LOST` on all sessions at once
- sessions → error → every tool call refused `REALM_NOT_ACTIVE` → Omp sessions stop

Evidence: `.runs/realm-daemon-allfails.log` (openat/unlink errno=38 at the refusal
instant), `.runs/daemon-filter.bin` (dumped BPF, USER_NOTIF on write ops),
`.runs/catch-write-not-atomic.out` (throw stack), listener scan (no live holder).
The capacity 5→10 constants change (45d1a9bf) is causally innocent; the correlation is
the deploy restart launching the daemon from a supervised exec context.

A seccomp filter cannot be removed in-process. The only fail-closed behavior is to
refuse to launch or serve under confinement, with an actionable error.

## Tasks (one atomic commit)

1. `src/core/errors.ts`: add `DAEMON_CONFINED` (retryable: false) with an actionable
   reason; update the header note. `test/core/errors.test.ts`: EXPECTED_CODES +
   CATALOGUE_SIZE 31→32.
2. `src/daemon/confinement.ts` (new): `refuseWhenConfined(readStatus?)` — parse the
   `Seccomp:` field of `/proc/self/status`; any non-zero mode throws `DAEMON_CONFINED`;
   unreadable/malformed status is unknown, not confined (proc-identity.ts precedent).
   Private parser; reader seam for tests. No new export beyond the guard (export-usage
   gate: used by launch.ts and main.ts).
3. `src/daemon/launch.ts`: `launchFilteredDaemon` calls the guard first (new optional
   `refuseConfined` seam parameter, default `refuseWhenConfined`); a confined launcher
   refuses before any spawn.
4. `src/daemon/main.ts`: `DaemonDeps.refuseConfined?` seam; `runDaemon` calls the guard
   first in its outer try; the existing catch emits `daemon.failed` with the code and
   returns 1.
5. Tests: `test/daemon/confinement.test.ts` (modes 0/1/2, absent/malformed field,
   throwing reader); one launch refusal test (no spawn); one entry refusal test
   (exit 1, one `daemon.failed` line, start never called).
6. Docs: AGENTS.md daemon layout line + Safety note; README "Initialize and start"
   note: launch the daemon from an unconfined context (plain shell or systemd unit
   without SystemCallFilter), not from inside a supervised agent exec.

## Verify

- `npm run typecheck && npm run lint && npm run build`
- `node --test dist/test/daemon/confinement.test.js dist/test/daemon/launch-runtime.test.js dist/test/daemon/main.test.js dist/test/core/errors.test.js`
- `npm test` (full suite), `npm run check:gates`, `npm run check:docs`,
  `npm run test:coverage` (new module must be loaded; floors hold)

## Out of scope

- The external harness whose supervisor died (user infrastructure; reported).
- Driver-entry confinement check (driver runs under a systemd unit, unconfined;
  follow-up if desired).