# Phase 88 Plan — Muse SSH connector

**Requirements:** V13-MUSE
**Waves (disjoint files, parallel):** W1 egress code+tests; W1 host-id code+support data; W1 docs — one integration owner (orchestrator) verifies union.

## Tasks

1. Egress: `src/runtime/egress.ts` — admit exact 100.64.0.0/10 literals (`case 100` → true), header comment records HITL amendment; `test/runtime/egress.test.ts` — 100.x cases move refused→accepted, neighbours unchanged.
2. Host: `HOST_IDS` += `muse-ssh` (`src/host/types.ts`); runtimes entry cloned from muse-code shape (shared contract in 88-CONTEXT); support registry/matrix rows; host-count assertions 22→23.
3. Docs: `docs/integration/hosts.md` muse-ssh section, `docs/hosts/snippets/muse-ssh.md`, support matrix row, README row; doc-sync tests updated only if enumerating.
4. Parent verification: typecheck, lint, targeted tests (`egress`, host registry/matrix, docs), `check:gates`, `check:docs`, `check:mcp` — once, on union.
5. PR `feat(v13): muse-ssh host id + tailnet-IP egress (Phase 88)`; merge on green CI skipping review (HITL waiver, Muse Review 429).
6. Live proof (Phase 87 register if not runnable now): `realm host install muse-ssh` on this host + `realm mcp --host muse-ssh` from a project folder connects; sandbox exec to named tailnet IP:port succeeds or is recorded waiver with supervisor finding.

## Acceptance

- 23 host ids; `muse-ssh` installs/tests/docs agree; egress tests prove exact-100.x admitted, all other D-77 ranges still refused.
- No live claim without receipt (tier stays config-only until then).
