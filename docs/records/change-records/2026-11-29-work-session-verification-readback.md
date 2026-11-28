---
security_evidence:
  review_areas: [delivery, runtime]
  workstreams: [WS-007]
  reviewed_artifacts:
    - src/delivery-art/work-session-controller.js
    - docs/api/openapi.json
  notes: The existing authenticated Work Session response projects bounded failed-check names and summaries for the checked owner revision.
---

# Work Session verification readback

## Summary

After verification fails, the Work Session can show the failed checks and
their recorded reasons so the operator can decide what to correct.

## Classification

Owner-repo maintenance for the existing Delivery Work Session. Landing unit
`delivery-change-group-broker` supplies the optional response field used by the
companion Console change.

## Ownership

The Broker owns verification evidence and the Work Session response. The
Console displays the returned checks and retains the existing retry workflow.

## Root Cause

The response exposed the retry state but omitted the failed checks already
recorded for the current source revision.

## Source Changes

Expose up to 24 failed checks from the existing blocked evidence acquisition.
Each check must cite the session's owner repository and the checked revision.
Only the bounded name and summary enter the response. The existing caller
authorization, command handling, and evidence storage govern this read.

## Artifact And Deployment Evidence

The owner test exercises the failed, passed, stale-revision, and other-owner
cases. The Console preview exercises the failed-verification view. The
OpenAPI contract describes the optional response field.

## Live Verification

Live activation remains pending the exact composed release review. The
existing Console retry action reads the result of its original command.

## Follow-Up

Land the Broker before the Console patch. Verify the exact paired revisions
under the supported Platform rollout. Rollback restores the preceding
reviewed composition and retains the existing evidence records.
