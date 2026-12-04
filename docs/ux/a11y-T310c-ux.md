# A11y Requirements — T310c operator surfaces (WCAG 2.2 AA)

**Task:** `T310c-ux` · **Correlation:** `310ca0dd-c66a-4d06-83fa-3895cf985b7f` · **Tokens:** `docs/ux/tokens.json` (unchanged) · **Spec:** `docs/ux/spec-T310c-ux.md`
**Target:** WCAG-2.2-AA. Every measured value below comes from a tool call in this run; unmeasured areas are `not audited`, never assumed compliant.
**Provisional:** true (no brand guide → system default theme; re-review on brand arrival).

## Requirements (area, criterion, threshold, measured, status)

| Area | SC | Threshold | Measured (this run) | Status |
|---|---|---|---|---|
| Text contrast primary | 1.4.3 | ≥4.5 | `#111827` on `#ffffff` 17.73 (`ux_contrast`) | PASS |
| Text contrast error (fail-closed/refusal states) | 1.4.3 | ≥4.5 | `#b91c1c` on `#ffffff` 6.47 (`ux_contrast`) | PASS |
| Text contrast muted (secondary lines) | 1.4.3 | ≥4.5 | `#4b5563` on `#ffffff` 7.55 (`ux_contrast`) | PASS |
| Full palette | 1.4.3 | ≥4.5 | `scripts/ux_tokens.py` PASS, 0 findings, min pair 6.47; bun twin ok | PASS |
| Focus indicator contrast | 1.4.11 | ≥3 | `#2563eb` on white/widget/secondary: 5.17/4.95/4.7, lowest 4.7 (`ux_focus_contrast_check`, meets true) | PASS |
| Target size (5 interactive ids) | 2.5.8 | ≥24 px | `ux_target_size_check` 5/5 meet minimum, failing [], compliant true | PASS |
| Animation bound + reduced motion | 2.2.2 / policy | ≤5000 ms + variant | max 200 ms, 0 over limit, 0 without variant, compliant true | PASS |
| State coverage ×4 screens | — | default/loading/error/empty/success | `ux_state_coverage_check` complete true ×4, missing [] | PASS |
| Token names | — | kebab-case, depth ≤4, roots, no dupes | `ux_token_name_check` conforming true (31 checked) | PASS |
| Spacing grid | — | multiples of 4 px | `ux_spacing_scale_check` on_scale true [1,2,3,4,6,8,12,16] | PASS |
| Breakpoints | — | unique, ascending, base 0 | `ux_breakpoint_order_check` valid true, starts_at_zero true | PASS |
| NFR-A1-310c labels | 1.4.1 | 100% labeled controls | spec: every status has a text label + shape cue (`●`/`○`, brackets); color never sole cue | PASS* |
| NFR-I1-310c locale strings | — | 0 embedded literals | spec copy is fixed English operator text with stable codes; A08 scan owns the literal count | PASS* |

\*PASS\* dispositions: NFR-A1/NFR-I1 are spec requirements for A06 to implement and A08 to verify — A04 verified the spec shape and the token floor; implementation still needs A06/A08 proof.

## Non-visual surfaces (CLI specifics)

- All four screens are text-first: labels survive `NO_COLOR`, pipes, and `2>&1` capture. Never gate meaning on ANSI color.
- Blocked (HITL prompt, waiver rows) is never rendered green or pass-adjacent; `BLOCKED — owner decision required` is a heading.
- Machine lines (codes/ids) and human lines (reasons) stay separate channels; screen readers consume code first, reason second.
- Focus order per screen is spec order and reachable; status lines are `role="status"`, `aria-live="polite"`, never in tab order.

## Verdict

`shared_verdict` on final severities → `pass`. Tokens unchanged, fidelity lofi, provisional true.
