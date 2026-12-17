---
security_evidence:
  review_areas: [runtime, delivery]
  reviewed_artifacts:
    - src/proposal-workflow/register.js
    - docs/api/openapi.json
    - test/proposal-register.test.js
    - src/delivery-intake-register.js
    - src/delivery-activity-reader.js
    - src/repository-custody/store.js
    - src/workflow-activity/service.js
    - src/app.js
    - src/revision-reader.js
    - src/orchestration/temporal-adapter.js
  findings: []
  risks: []
  workstreams: [WS-007]
  notes: Proposal read maintenance preserves authenticated caller scope and backend authorization. Rehearse linked status loss, exact readback, and composed owner recovery before publication.
---

# Verify linked Delivery status for Proposal register reads

## Summary

Read linked Delivery root status through the existing scoped status query.
Show Needs source when the full register contains a link whose status cannot
be confirmed. Return unavailable when the unknown status can change the
requested filtered set or its counts.

## Classification

- area: authenticated Proposal register and status counts
- type: owner maintenance with composed Console readback
- runtime impact: query efficiency and response coverage

## Ownership

Operator Orchestration Service owns the register selection and the linked
source query. Governance Operations Console owns the presentation and retry.

## Root Cause

The page assumed that a handoff with unavailable Delivery state was Done.
Counts required a verified status. One linked read failure could move
Retired proposals into Done or present a false empty Retired result.

## Source Changes

Use the scoped status-only native lookup and preserve evidence custody.
Retain the Proposal and Delivery write authorities, scope checks and original
record detail path. Search complete proposal text before returning register
excerpts. The register reads 25 rows per source page. Count windows use one
source read of up to 100 rows and keep their original cursor positions.
Only relevant open routes require a confirmation journal lookup for counts.
A pending repository confirmation and a request for a new repository remain
distinct. Denied reads propagate to the caller.

## Related register and activity reads

The same Console release uses scoped Delivery Intake pages, activity
summaries, time filtering and exact event inspection. A handoff invalidates
the Intake view. The caller and source version constrain reuse. Unavailable
coverage stays visible. Follow the cursor even when a filtered page is
empty. Loading a record still requires an authorized detail read.

Revision checks allow unchanged lists to avoid loading every record.
Repository custody keeps a derived index in the existing private directory.
It checks source revisions before reuse and rebuilds an invalid index from
the saved records. The original records remain authoritative. No additional
external disclosure, approval or write permission is introduced.

See the [workflow activity guide](../../operations/workflow-activity-operator-surface.md),
[Delivery guide](../../operations/delivery-workflow-operator-surface.md) and
[repository custody guide](../../operations/repository-custody-workflow.md).
Check a changed or unreadable source, a denied caller, filtered continuation,
concurrent opens and a process restart. Roll back the application with the
matching Console revision. Retain the original requests and activity history.

## OpenProject form boundary

The OpenProject client changes are read-only. The typed collection probe,
scoped proposal lookup, Delivery ordering and status checks use GET. Tests
cover the project and type filters, page bounds and linked status lookup.
There is no change to a writable field, allowed value, form schema, PATCH or
creation request. Existing write paths still require their live form checks.
This release does not submit a form to validate a register read.

## Artifact And Deployment Evidence

The source candidate remains in review. Any publication needs exact owner
revisions, an admitted runtime rehearsal and a verified rollback.

## Local Verification

The same linked-record simulation at 25, 48, 1,000 and 10,000 proposals
kept first-page reads at 25 rows. At 10,000, counting used 100 source list
calls instead of 400. Both exact counts and the last-record search still
examined the full backlog. These tests use an in-memory source and do not
establish deployed latency or a maximum supported backlog.

## Live Verification

Owner cases cover a confirmed Retired link, an unavailable linked status,
outcomes independent of Delivery, unrelated search scope, cursor binding, and
authorization. Check the normal Console register, count scope and exact
record with the candidate source. Review exact composed runtime evidence and
the scoped rollback before activation.


## Follow-Up

Rehearse the Console view with the exact owner revisions and compare read
cost at representative data sizes. Confirm live state through the existing
Platform activation and rollback path after publication approval.
