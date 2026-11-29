---
security_evidence:
  review_areas: [identity, delivery, runtime]
  reviewed_artifacts:
    - src/delivery-service.js
    - src/openproject-client.js
    - src/delivery-art/source-executor-server.js
    - src/delivery-art/source-realization.js
    - test/delivery-service.test.js
  workstreams: [WS-007]
  notes: Repository correction retains the original authenticated action and requires a current unstarted story without a Work Session. Follow-up source editing stays on the admitted branch and verifies the exact base content.
---

# Recover and continue Delivery work

## Summary

Operators can see the original outcome of interrupted Delivery actions,
correct the repository on an unstarted story, and continue editing in the
same unmerged branch after first applying a saved draft.

## Classification

Broker owner maintenance under Landing Unit
`console-workflow-owner-corrections`. The changes ship with the matching
Console workflow maintenance.

## Ownership

The Broker owns command results, Work Session checks and the bounded source
executor. OpenProject owns the current work item and its update version.
The Console shows the current result and guides the next action.

## Root Cause

The prior workflow could lose the original command outcome, allow a
repository correction without a current Work Session check, and treat a
follow-up source edit as a first edit after the branch had advanced.

## Source Changes

- Repository correction takes the existing mutation lock and checks for a
  Work Session. OpenProject checks the current story type and status and
  validates the same version used for the write.
- Scoped reads support regular UTF-8 files up to 4 MiB and return the requested
  section. A follow-up draft verifies the exact branch, file digest and
  approved source access before it can be applied.
- Command and completion readback use the existing caller and work-item scope.
  Successful recorded effects remain attributable to the original operation.

## Artifact And Deployment Evidence

Publish the reviewed Broker and Console revisions through the existing
Platform composition. Retain the previous accepted revisions and verified
frontend artifact for rollback.

## Live Verification

- The disposable OpenProject rehearsal corrected the repository on the exact
  unstarted story and read the changed field from the owner. The existing
  work-package form schema resolves the writable Owner Repo field at the
  current lock version. The successful update and subsequent readback proved
  that field contract against the rehearsal owner.
- Disposable Work Structure, PI Planning and Work Session preparation runs
  recovered the original receipt after an interrupted response. The editor
  rehearsal renewed the existing Platform session, read 600 bytes from a
  3,535,000-byte file, rejected a stale edit, and applied two reviewed commits
  in one isolated branch.

## Follow-Up

Verify current Work Session readback and the Console's affected workflows
after activation. Restore the prior approved pair if a release regression
prevents normal Delivery use.
