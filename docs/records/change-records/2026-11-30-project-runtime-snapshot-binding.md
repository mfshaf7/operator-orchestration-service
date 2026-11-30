---
security_evidence:
  review_areas: [delivery, runtime]
  workstreams: [WS-007]
  reviewed_artifacts:
    - dev-integration/profiles/accepted-idea-delivery/scripts/run_delivery_source_executor.sh
    - test/devint-host-service-profile.test.js
  notes: Bind the host source executor to Platform's fixed, private snapshot directory only for the accepted composed project runtime. Existing authorization and capture validation continue to apply.
---

# Restore the project runtime snapshot binding

## Summary

The local Console host source executor receives the same reviewed snapshot
directory that Platform reads when starting a saved project draft.

## Classification

Broker host-runner maintenance supporting the first local publication of
the isolated project runtime in Epic #1384.

## Ownership

Platform resolves and accepts runtime admissions. The Broker profile
launches the host source executor and gives it the admitted directory.

## Root Cause

The composed activation provided the named project binding to the Broker.
The detached host executor did not receive the snapshot directory, so
Run failed before accepting its command. The earlier isolated runtime
rehearsal supplied a separate snapshot directory directly.

## Source Changes

Use the fixed Platform path from installation-private state, after the
existing Security decision and exact project admission have been resolved.
Keep scope, draft validation and Stop and Resume authority with their
current owners. Test the actual launcher with an admitted and a mismatched
decision, and verify the existing path when project runtime is disabled.

## Artifact And Deployment Evidence

Review the exact Broker revision in the existing accepted composition.

## Live Verification

Check the original Run result and replay only its retained intent if the
owner confirms it was never accepted. Confirm the exact saved source,
browser preview, and Stop and Resume readbacks on the isolated pilot.

## Follow-Up

Record the pilot evidence in the existing publication closeout.
