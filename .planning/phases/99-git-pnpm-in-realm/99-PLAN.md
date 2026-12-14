# Phase 99 Plan
Lane A (image): sandbox/Dockerfile runtime stage + build:image + expected-digests update + verify script pins.
Lane B (policy/doctor/docs): init templates egressAllow, doctor dev-tools check, runbook update, AGENTS layout if new module.
Join: orchestrator rebuilds/verifies image digests, live fixture proof in real realm, gates, PR 5/5 + green CI.
