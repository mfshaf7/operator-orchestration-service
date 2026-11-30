---
security_evidence:
  review_areas: [delivery, runtime]
  workstreams: [WS-007]
  reviewed_artifacts:
    - src/project-runtime/commands.js
    - test/project-runtime-saved-source.test.js
  notes: The currently admitted no-runtime setup denies new Run before source capture and command retention. The existing source-only save path and original command history remain available.
---

# Reject Run for source-only projects

## Summary

Projects configured without a running app can edit and save source
without adding a runtime command or snapshot.

## Classification

Broker source-behavior repair under
`maintenance-project-runtime-source-only-broker`, supporting the
existing Epic 1384 documentation-only qualification.

## Ownership

Platform determines the admitted recipe. The Broker applies that
selection before retaining a new Run. Console presents the corresponding
source-only workflow.

## Root Cause

The Broker accepted a Run for a no-runtime setup and asked Platform to
process it. Platform declined before creating a workload. The Broker
retained an unknown Run even though the setup had no runtime.

## Source Changes

Reject new Run after checking the exact saved source and configuration
and before capture, retention, and dispatch. Keep existing command
readback and source editing available. The authorization and setup
binding continue to use the existing owner contracts.

## Artifact And Deployment Evidence

Review the Broker repair with the corresponding Console change before
recording the documentation-only qualification. The shared runtime
activation has its own later checkpoint.

## Live Verification

In an isolated Markdown-only project, Platform admitted the no-runtime
setup. The corrected Broker returned the source-only result with zero
snapshots, retained Run commands, owner dispatches, and workloads.

## Follow-Up

Use the matching Console revision for the source-only rehearsal before
opening the shared-runtime activation checkpoint.
