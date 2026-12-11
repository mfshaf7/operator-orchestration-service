---
security_evidence:
  review_areas: [delivery, runtime]
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Delivery PI board and carryover

## Summary

The Delivery walkthrough maintenance batch unifies Delivery stage registers
and gives Execution one board scoped to a selected planning increment.

## Classification

Delivery workflow maintenance under the approved walkthrough batch.

## Ownership

The Broker owns the Delivery reads and the reviewed carryover command. Platform
owns the native OpenProject PI projection and Catalog calendar. Console owns
the operator confirmation and receipt view. Each owner has a separate landing
unit. Land Platform, Broker, and Console in that order and validate the composed
release before activation.

## Root Cause

Delivery read broad Execution data at entry and split some registers by
lifecycle to reduce load. The board had no authoritative read scoped to a PI
and no reviewed transition for unfinished work across dated PIs.

## Source Changes

### OpenProject contract evidence

The existing service credential reads work packages through OpenProject
visibility. The Platform PI projection is read-only and returns bounded
pages, the original Epic, and historical PI assignments from visible journals.
The Broker binds PI, package, cursor, and previous-PI count to the request
before the Console consumes the response.

The carryover command reuses the native work package update form schema,
the writable Target PI and Iteration custom fields, the current lock version,
and the existing write identity. The Platform Catalog still owns the dated
calendar and native version dates. The Broker requires the Console-specific
caller credential, a current Console session and the configured operator
binding to match the command's accepted operator. It compares the source PI and
status, checks the destination objective and saved iteration, checks parent
and dependency ordering, and checks for open work sessions under the existing
work-item mutation locks. Completed work remains in its original PI. Carryover
records an accountable command receipt in the source package journal. After
a lost response the Console reads that receipt by the original command ID.

## Artifact And Deployment Evidence

The Broker suite covers page and scope binding, dated destination windows,
closed and stale items, dependency checks, and the original receipt. The
release checklist also requires a disposable native OpenProject round trip
through the Console. Record the rehearsed source revisions, hosted checks and
rollout receipts with the publication evidence.

## Live Verification

After rollout, read the selected PI, summary and retained work in the normal
Console and compare each to its authoritative Delivery read.

## Follow-Up

Restore the previous reviewed composition if release
verification fails. A committed work assignment remains in OpenProject and
requires an explicit reviewed correction.
