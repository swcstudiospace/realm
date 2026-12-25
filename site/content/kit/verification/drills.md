---
title: "Drills: rollback and recovery proof"
---

# Drills: rollback and recovery proof

A drill is a live-window run of a failure: crash the thing, run the
recovery by hand exactly as the runbook says, record the receipt.
This repo's drills (each owns a receipts dir and a floor rule): the
production live suite (ten scenarios over the real stack), the Omp
live harness, the escape suite, and the live-debt register
(`docs/verification-evidence/live-debt.md`).

An adopting repo copies the shape, not these drills: a drill = one
directory containing a runbook, one command that runs it, and one
receipt per run matching `receipts.schema.json`. A drill whose
receipt is missing is an undone drill; a drill whose runbook is
missing is not a drill at all.
