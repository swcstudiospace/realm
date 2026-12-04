# Desktop detection contract (WS3, minimum viable — Phase 70)

Scope: detection only. No transport, no input injection, no admission change
(`sandbox/Dockerfile.desktop` NON-ADMISSION binds through Phase 74).

## State

- `GET /desktop/state` answers `200` with no machine present.
- Body: `{ admission: "refused-until-phase-71", label: "desktop disconnected",
  correlationId }`.
- Boot rule (AC-119): Omp starts with no machine within 60 s
  (`DESKTOP_BOOT_BUDGET_MS`) and reports `desktop disconnected`.

## Refusals

- `POST /desktop/attach` → `409 refused-until-phase-71`, 0 session bytes.
- `POST /desktop/input` → `409 refused-until-phase-71`, 0 input bytes.
- Catalogue codes (`src/core/errors.ts`, NFR-I1-310c): attach refuses with
  `REALM_NOT_ACTIVE` (retryable `true`); input refuses with `POLICY_DENIED`
  (retryable `false`). Shape: `{ code, retryable, correlationId }`.

## Receipt / marker probe

- Screenshot receipt: PNG `>=1024x768` passing the triple non-blank gate
  (`>=1%` non-dominant pixels, `>20KiB`, `>=16` distinct RGB), written outside
  the repo only.
- Sidecar (dated): `{ imageDigest, pngSha256, geometry, verdict, date }`.
- Marker probe: the caller supplies observed booleans only
  (`DesktopProbes { admitted, machinePresent }`); the module never re-probes.

## Env selection (edge-only)

- Environment/session selection happens at the edge (the caller), never inside
  the detection module: the caller resolves the session id and passes only
  booleans and ids in; detection orders and names what the seams observe.

## Machine selection (keyed by session)

- No machine loaded at boot → `NullMachine`: answers state, refuses
  attach/input fail-closed per above.
- Only on desktop connect inside the same Realm, driven by declared
  capability → `NestedMachine`: loaded once per `sessionId`, attachment plus
  one write probe; one induced failure refuses fail-closed with 0 silent
  bypass (AC-120). Selection key is `sessionId`, never ambient state.

## Transport amendment (Phase 71 WS3 — X15-O2 design closure)

Decision (loopback vs declared port): control-socket path only. RDP session
bytes ride the existing user-only control socket
(`unix:///state/control.sock`, dir 0700 / socket 0600). The declared RDP
port is rejected for Phase 71; no network listeners are opened beyond the
control socket, and any future loopback-bound port would need a new recorded
decision plus A10 co-sign (out of scope for Phase 71).

Token-binding rule: the capability token is verified before any session byte
flows; without a valid token carrying the attach capability the path takes
the refusal branch with 0 session bytes. A token never widens policy (per
the X11 elevation row).

Versioned receipt: the allow path records policy decision +
capability-token hash + timeout + correlationId, with the correlationId on
both audit lines (dispatcher `#audited` pattern). The token hash shape is
`isTokenHash` lowercase hex sha256; the raw token is never persisted,
logged, or audited (`secretFree` holds). Screen pixels and session bytes
never land in audit lines or logs.

Contract mapping (`api-desktop-attach.yaml` 1.0.0, `DESKTOP_CONTRACT_VERSION`
`1.0.0`): `DesktopStateResponse` ↔ `desktopState` (admission
`DesktopAdmission`, disconnected label with no machine present per AC-119);
`AttachResponse` ↔ `desktopAttach` (attached judged solely by
`attachProbeOk` against `DESKTOP_PROBE_BUDGET` per AC-118 — anything else is
not a completion, never a partial attach); refusal shape ↔ `refuseAttach` /
`refuseInput` catalogue codes. Budgets cited by symbol only:
`DESKTOP_BOOT_BUDGET_MS` (AC-119), `DESKTOP_PROBE_BUDGET` (AC-118).

Scope: NON-ADMISSION lifts ONLY for the single versioned attach receipt; no
input path (Phase 72), no viewer (Phase 74). Implementation units wait on the
threat-model X15-O2 A10 co-sign.

Refs: phase 71 U1.
