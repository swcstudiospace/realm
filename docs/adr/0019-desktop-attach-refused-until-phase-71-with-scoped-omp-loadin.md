# ADR-0019. Desktop attach refused until Phase 71 with scoped Omp loading

- **Status:** accepted
- **Date:** 2026-11-30
- **Deciders:** A03
- **Task:** T310c-arch

## Context and Problem Statement

T310c slices E/F: proof image localhost/realm-desktop-proof:phase70 advances only inside authorized phase scope; Omp must start without a machine and load it only on desktop connect in the same Realm capability-driven

## Decision Drivers

- TBD

## Considered Options

- Admit desktop early in create path
- Load machine at Omp startup always

## Decision Outcome

Chosen option: "Keep NON-ADMISSION refusal on create/verifyInspect/doctor; publish API-DesktopAttach 1.0.0 proposed with /desktop/state answering disconnected sans machine; attach/input refuse fail-closed until Phase 71+/72 admit".

### Positive Consequences

- TBD

### Negative Consequences

- TBD

## Consequences

Phase 70 stays proof-only; slice F startup stays light with fail-closed refusal; attach/input have versioned contracts before Phase 71/72 tasks claim them
