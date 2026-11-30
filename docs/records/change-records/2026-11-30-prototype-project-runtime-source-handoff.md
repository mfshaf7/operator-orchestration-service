---
security_evidence:
  review_areas: [delivery, runtime]
  workstreams: [WS-007]
  reviewed_artifacts:
    - src/source-authoring/runtime.js
    - test/project-runtime-saved-source.test.js
  notes: Forward the existing caller-bound Prototype source operations through the production facade. Snapshot capture and dispatch retain existing source lease checks.
---

# Connect Prototype saved source to project runtime

## Summary

Run from the Prototype editor can capture the exact saved draft and start it
under the same source authority. The Console reads the original command when
the owner response is interrupted.

## Classification

Broker composition maintenance for the approved isolated publication under
Epic #1384. The project runtime scope and its Platform admission stay the same.

## Ownership

The Broker facade binds callers to the accountable operator and composes the
existing Prototype authoring and runtime services. Platform remains the setup,
lease and instance authority.

## Root Cause

The production facade exposed draft readback but did not expose its
already-implemented scoped capture and lease methods. The original Run
therefore returned an internal error before retaining its acknowledgement,
even after Broker PR #452 corrected the separate executor directory binding.

## Source Changes

Forward both operations through the existing identity binding. Exercise the
normal HTTP Run through the production facade, actual snapshot bytes, first
dispatch, and subsequent Delivery reconciliation with the same test that
covers source handoff and interrupted response recovery.

## Artifact And Deployment Evidence

Use the exact reviewed Broker source in the existing composed Security
decision. Reproduce the original HTTP 500 and verify the corrected HTTP 202
with the exact draft and a single owner dispatch.

## Live Verification

Read the original command before replay, confirm the saved-source preview,
verify Stop and Resume, and stop the disposable copy after the check.

## Follow-Up

Record the pilot proof in the existing publication closeout.
