# Coverage floors: schema and measure-first workflow

The coverage gate is a per-directory ratchet, not a global threshold. Node's
own `--test-coverage-*` thresholds are global, so
`scripts/check/coverage.mjs` exists: it runs the compiled suite under the
Node test runner's lcov reporter, sums lines, branches and functions per
source directory, and compares each sum against the floors in
`scripts/check/coverage-floors.json`.

## Schema (`scripts/check/coverage-floors.json`)

```json
{
  "gateNode": "22.x",
  "tolerance": 1,
  "reportOnly": false,
  "floors": {
    "src/fs": { "lines": 91, "branches": 87, "functions": 99 },
    "src/core": { "lines": 97, "branches": 95, "functions": 96 },
    "src/tools": { "lines": 96, "branches": 92, "functions": 99 },
    "src/host": { "lines": 95, "branches": 93, "functions": 98 }
  }
}
```

- `floors[<dir>]` names the minimum accepted `lines`, `branches` and
  `functions` sums for that source directory.
- `tolerance` is subtracted from each measured value when floors are raised.
- `reportOnly: false` means a floor breach fails the run. With
  `"reportOnly": true` (or `--report-only` on the command line) the table
  still prints but the exit code stays 0.
- `gateNode` pins which Node version's numbers the floors were measured with;
  only that version's CI leg enforces them.

Beyond the numbers, the script also fails on two structural findings: a
source whose compiled file has no lcov record (an unloaded file nobody
imports — totals alone would overstate coverage) and a source with no
compiled file (run `tsc` first). Exit codes: the suite's own non-zero code
wins; otherwise 0 ok or report-only, 1 a floor breach or an unloaded/unbuilt
file, 2 usage or configuration error.

## Measure-first workflow

Never hand-write a floor. The workflow is:

1. `npm run test:coverage` — compile, then run the suite and print the table.
2. To preview without failing: `node scripts/check/coverage.mjs --report-only`.
3. To evaluate an existing report without re-running the suite:
   `node scripts/check/coverage.mjs --lcov <file>`.
   `--floors <file>` points at an alternate floors file (default: the
   `coverage-floors.json` beside the script).
4. After genuinely improving the suite, raise the floors to the new measured
   values with `node scripts/check/coverage.mjs --write` (floor = measured
   minus tolerance, never lower than the current floor). Commit the updated
   `coverage-floors.json` with the tests that earned it.

`--write` never lowers a floor: a weakened suite must fail loudly, not
quietly ratchet the gate down.

## Worked failure example: floor breach

A change adds branch-heavy error handling to `src/fs` without tests for the
new branches. The next CI gate leg runs `npm run test:coverage` and the run
exits 1. The report shape is a per-directory table with the breaching cell
flagged, followed by a findings list, for example (illustrative values):

```
dir       lines  branches  functions
src/fs       93        85         99      <- branches below floor 87
src/core     97        95         96
...
coverage: 1 finding
coverage: src/fs branches 85 is below floor 87
```

The fix lands in this order: add the missing branch tests first, re-run to
see the measured value genuinely above the floor, and only then consider
`--write` to ratchet the floor up to the new level. If the new code is
intentionally untestable at the unit level, that is a design discussion, not
a `--report-only` flag: the default stays enforcing.
