---
quick_id: 261210-lpz
slug: fail-closed-seccomp-confinement-detectio
date: 2026-12-10
status: complete
---

# Summary: refuse to launch or serve the daemon under seccomp confinement

## Root cause (proven live, 2026-12-10)

The realm daemon launched at 14:39 UTC (during the capacity-10 deploy restarts) inherited a
24-instruction seccomp `USER_NOTIF` filter from its launcher, a supervised agent exec. The filter
forwards every file-mutation syscall (open/openat with write flags, openat2, creat, rename*, link*,
unlink*, truncate) to an external userspace supervisor. While the supervisor lived, writes were
approved; when it died (~15:03 UTC; earlier bursts 13:36 and 14:20–14:25 for prior daemon
instances), every intercepted syscall failed with `ENOSYS`:

- checkpoint-lock / session-record writes → `WRITE_NOT_ATOMIC` + `CLEANUP_FAILED`
  (breakpoint stack: `publishLock → operationError`; temp-file unlink fails too)
- audit appends → `AUDIT_WRITE_FAILED`
- the daemon's `openshell` CLI probe children inherit the filter → `OPENSHELL_GATEWAY_LOST`
  on all sessions at once (gateway itself healthy, 0–1 ms latencies in its journal)
- sessions → error → tool calls refused `REALM_NOT_ACTIVE` → Omp sessions stop

Evidence (kept outside the repo, in the checkout's untracked `.runs/`): syscall captures with
errno=38 at the refusal instant, the dumped BPF filter (`daemon-filter.bin`, USER_NOTIF on write
ops; the sandbox runner's filter is 1476 instructions — a different installer), the CDP throw
stack, and a listener scan showing no live holder of the daemon's notification fd. The daemon is
on the host (PID 1 namespaces), not inside a sandbox. The capacity 5→10 constants change
(45d1a9bf) is causally innocent; the correlation is the deploy restart launching the daemon from
a supervised exec context. The supervising harness is external to this repo (owner infrastructure).

## Recovery (operational, performed live)

SIGTERM could not complete (the shutdown path itself writes); SIGKILL + `realm up` from an
unconfined shell relaunched the daemon (Seccomp: 0), startup adoption re-adopted all four
containers, sessions reached active. The restarted daemon voids the capability gate's in-memory
verified-session records (documented n2-2 behavior): the stuck Omp session self-healed at the
client's token renewal (15:54:24 UTC, `capability.session_established`, then write/exec `done`).

## Change (one atomic commit)

- `src/core/errors.ts`: `DAEMON_CONFINED` (retryable: false), actionable reason; catalogue 31→32.
- `src/daemon/confinement.ts` (new): `refuseWhenConfined(readStatus?)` parses the `Seccomp:` field
  of `/proc/self/status`; any non-zero mode refuses; unreadable/malformed is unknown and passes
  (proc-identity.ts posture). Private parser, reader seam.
- `src/daemon/launch.ts`: `launchFilteredDaemon` refuses before any spawn (seam parameter).
- `src/daemon/main.ts`: `runDaemon` refuses before any config read or serve; the existing catch
  logs `daemon.failed` with the code and exits 1.
- `src/runtime/driver/grpc-status.ts`: `DAEMON_CONFINED → FAILED_PRECONDITION` (Record is total).
- Tests: `test/daemon/confinement.test.ts` (7 cases), launch refusal (no spawn, no log file),
  entry refusal (exit 1, one failure line, no config read, no start); catalogue pins updated;
  OMPR-05 closure pin 48→49 (decision recorded in the test comment).
- Docs: AGENTS.md daemon layout + Safety bullet; README "Initialize and start" launch-context note.

## Verification

- typecheck, lint, build: clean.
- Targeted: confinement + launch-runtime + main + errors tests 94/94; extension-load 3/3.
- check:gates (gate-closure, module-size, export-usage, lockfile, timing, harness): all green.
- check:docs (host-paths, agents-sync, default-mode): green.
- npm test: 6765 tests, 6664 pass, 0 fail, 101 skipped (Podman/live gated).
- npm run test:integration: 610 tests, 515 pass, 0 fail, 95 skipped.
- npm run test:scripts: 566/566. check:pack and check:mcp: green.
- npm run test:coverage (local Node v24.18.0): suite ran; 3 function floors read below the
  Node 22.x-calibrated values (src/fs 97.33/99, src/core 95.65/96, src/tools 97.78/99). The diff
  adds zero functions to any floor directory (data entry only in src/core/errors.ts), so the
  deltas are the Node-version measurement artifact; CI's Node 22.x gate leg is authoritative.
- Live: daemon Seccomp: 0, four sessions active, tool calls done (15:54 and 16:02 UTC).

## Out of scope / follow-ups

- The external harness whose supervisor died: owner infrastructure; identify it before launching
  long-lived services from supervised execs again.
- Driver-entry confinement check (driver runs under a systemd unit, unconfined today).
- The restart→token-renewal denial window (up to TTL) is documented n2-2 design, unchanged here.