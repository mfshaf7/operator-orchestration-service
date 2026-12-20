---
security_evidence:
  review_areas: [runtime]
  reviewed_artifacts:
    - contracts/proposal-workflow/register-result.schema.json
    - scripts/sync_proposal_openapi_schemas.mjs
    - docs/api/openapi.json
    - src/app.js
    - src/proposal-workflow/register.js
    - test/proposal-register.test.js
    - test/proposal-register-http.test.js
  findings: []
  risks: []
  workstreams: [WS-007]
  notes: Retain the original search limit. Bound the unfiltered opening to 25, 50 or 100 visible rows with up to 100 counted per request. Check caller, selection, access and count continuation separately from the visible row version. No new writes or data sources.
---

# Proposal register opening and lowercase search

## Summary

Accept the complete lowercase form of a valid search. Read the opening page and the first status counts together.

## Classification

Read-only Proposal register maintenance. Applies to register pages and counts.

## Ownership

The workflow service owns input validation, matching and the response contract.
The Console owns the field and resends the original term.

## Root Cause

The register rejected its own response for a query of 200 capital dotted
I letters. Lowercasing produced 400 code points. Prior tests covered too
much input but missed expansion after validation. The Console also waited for
the first page before requesting totals over the same source records.

## Source Changes

Allow up to 400 code points only in the returned selector. Keep the input at
200 UTF-16 units. Regenerate the OpenAPI contract. The HTTP regression
checks both search and summary results and proves oversized input fails
before a source read. Authorization, audit and the source remain unchanged.

The first unfiltered page can share one source read with the first count
window. Keep caller-bound row and summary positions independent. A
multi-window count checks for Proposal and Delivery edits before completing.
An access failure invalidates the read. Poll visible rows without repeating
the count or treating row versions as evidence for off-page totals.

## Artifact And Deployment Evidence

Local review based on dd6a710f. The new test failed with 400 before the change.
All 110 Proposal service checks and the generated API check passed. An
isolated Console and service read 48 simulated records in one source window
and 10,000 in 100 windows. All three page sizes passed the unchanged check.

## Live Verification

The installed service reproduced the rejection. Installed timings confirmed the second wait. Both corrections are in local review.

## Follow-Up

Deploy the additive service change before the Console. Repeat the boundary
search and measure rows and totals from the same click. Roll back the
Console first if necessary, then the service and its schema together.
