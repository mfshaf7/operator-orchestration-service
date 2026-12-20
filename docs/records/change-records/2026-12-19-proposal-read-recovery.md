---
security_evidence:
  review_areas: [runtime, delivery]
  reviewed_artifacts:
    - src/app.js
    - src/runtime.js
    - src/openproject-client.js
    - src/proposal-workflow/contracts.js
    - src/proposal-workflow/overview.js
    - src/proposal-workflow/overview-store.js
    - contracts/proposal-workflow/overview-result.schema.json
    - test/proposal-overview.test.js
    - test/openproject-client.test.js
    - src/proposal-target-application/service.js
    - src/proposal-target-application/store.js
    - src/proposal-workflow/register.js
    - src/proposal-workflow/service.js
    - docs/api/openapi.json
    - contracts/proposal-workflow/register-result.schema.json
    - test/http.test.js
    - test/proposal-workflow-service.test.js
    - test/proposal-register.test.js
    - test/proposal-target-application.test.js
    - test/proposal-target-http.test.js
  findings: []
  risks: []
  workstreams: [WS-007]
  notes: Preserve caller authorization and masked absence on ordinary GET. Only the authenticated Console may request explicit availability. Recheck the proposal under the existing transaction lock. Recheck record access on each history continuation. Only a caller-bound history continuation may reuse the single temporary event list for up to 60 seconds.
---

# Verify Proposal handoff availability and register reads

## Summary

A failed lookup could leave the Console offering a second handoff. Confirm
the source and packet for a first start. Keep an existing review separate
from an unavailable read. Protect continuations and match full review text.
Validate new titles and descriptions before sending a capture to OpenProject.

## Classification

- Area is Proposal reads and the first write of a Prototype handoff.
- Owner maintenance covers the authenticated service and Console caller.
- Runtime impact includes status checks, list queries and duplicate prevention.

## Ownership

The service checks source identity, availability and continuation. The
Console presents confirmed actions and read recovery. OpenProject retains
proposal state. Studio retains Prototype source authority.

## Root Cause

A masked lookup did not distinguish an unverified outcome from a genuinely
new handoff. Multiple application identifiers can name the same proposal.
Full native pages discarded their boundary ID. The search omitted review
fields and the source revision alone could miss confirmation recovery.
Large activity collections exceeded the response size for one history
page. Repeated full rows displaced later actions from the overview.
Separate searches for results and totals read the same source twice.

## Source Changes

Apply the existing 64 KiB command budget to new captures. Limit titles to
120 Unicode characters after trimming and descriptions to 4,096 characters.
Keep lookup and historical reads compatible with previously saved text.

A Console check verifies the ready proposal before reporting absence.
Keep ordinary caller-scoped reads and cancellation replay. Check for a
different application ID for the same proposal while holding the store lock.
Bind page positions to the request and caller. Verify the preceding ID when
there is a gap. Read wider source pages after an empty aligned scan.
Share only overlapping identical caller reads and retain per-request audit.
A pending confirmation flags the collection for a full recheck on refresh.
Use 100-record search and overview windows for the new callers. Preserve
ordinary 25-row responses. Return counts alone after the first visible
search page fills. Check actual ordinary rows before suppressing a repeat
download. Split visible events after source filtering, bind continuations
to the opened history and recheck access on every read. Reopen from source
on conflict. No new permission or write route.

The service now keeps a rebuildable, source-scoped summary in the existing
private state directory. Check the dedicated Console caller and project on
each read. Keep original descriptions, decisions and journal text out of
the file. Read visible action, request and handoff pages separately. Full
reconciliation remains necessary after deletion or ambiguous changes.
Stop the Console rollout before reverting the service. The private index
can be discarded without changing OpenProject.

## Artifact And Deployment Evidence

Local source and generated API changes for review. No image or deployment.
Roll out the compatible service before the Console. Roll back the Console
first. Discard stale continuations by returning to the first page.

## Local Verification

The OpenProject client change is read-only. The new listIdeaChanges method
uses GET on the existing project work package collection. Its test verifies
the project, idea type, ordering and page metadata. It introduces no form
submission, writable field or allowedValues change. The handoff checks guard
the existing target operation. No live mutation test is claimed here.

The Proposal service suite exercises masked access, scoped absence,
alternate identifiers, replay, stale pages, delayed confirmation and recovery.
A controlled check of 10,000 descending IDs found the final matching proposal
and verified totals in 100 source list reads. The previous draft needed 103
list reads and another 100 for totals. Results and counts agreed in 42
comparisons. History checks covered single collections and paged sources,
including 101 and 500 visible events and an unchanged record version.
Ordinary opening still uses separate totals. Wide searches still examine
the whole source for exact totals.

## Live Verification

Pending review and release. No live writes or delegated approval actions
were used for this check. The local evidence does not establish installed
latency or the behavior of journal timestamps on a live server.

## Follow-Up

Verify the composed service and Console against the same approved source
revisions, including real access loss and recovery. Check cold build time, screen behavior under contention, local file permissions,
and installed support for SQLite and FTS5 before closing the walkthrough.
