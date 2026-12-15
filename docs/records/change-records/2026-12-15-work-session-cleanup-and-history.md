---
security_evidence:
  review_areas: [delivery, runtime]
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Work session retirement and saved reviews

## Summary

Keep the final cleanup evidence stable across interrupted closeout. Show
every verified session for a completed work item without granting an action
against one of them.

## Classification

Owner maintenance affecting the existing Delivery broker, its source
executor and the read-only Work Session response.

## Ownership

OOS owns closeout, resource inspection and receipt lookup. The Console owns
read-only display. Platform retains authority over access revocation.

## Root Cause

A failed terminal write could advance the active manifest after archiving
its original generation. Git inspection could also mistake a failed lookup
for absence or a previously removed resource for new work. The history
reader assumed each work item had only one closed session.

## Source Changes

The broker reuses terminal evidence and preserves finished resource
outcomes. Publication identifies a newly created remote branch by the
exact push result and reviewed source binding. The executor records a
private removal attempt before issuing Git commands. Managed directory
removal follows the same rule. An uncertain prior removal with an existing
target blocks another deletion. Missing or conflicting evidence cannot
authorize a command.

Closed item reads can return multiple session summaries with one combined
review. A partial review cannot assert full verification. The existing
single-session response remains supported. The affected test suites
release only the temporary directories they created. A replaced directory
or an unrelated sibling stays untouched. OpenProject field mappings,
form contracts, permissions and mutation routes are unchanged.

## Artifact And Deployment Evidence

Review the [cleanup and history assessment](https://github.com/mfshaf7/security-architecture/blob/main/docs/reviews/components/2026-12-15-work-session-cleanup-and-history.md)
before local activation. Release the compatible Console reader first and update
the broker and its executor together. Keep the existing private work state,
attempt files, manifests and receipts on rollback. If the previous executor
cannot enforce an attempt record, suspend affected cleanup until verified.

## Live Verification

The local tests cover interrupted persistence, Git branch reuse, inspection
failures, retained work, partial reviews and ambiguous targets. Read-only
replay used saved receipts with simulated closed work items. Live services
still run the earlier code. No real work session was closed for testing.

## Follow-Up

Verify the composed release with a disposable owned work session and
read back both single and multiple historical results. Recheck the original
caller boundary and Platform access status independently. Keep historical
exceptions intact until their owners can reconcile the exact evidence.
