---
security_evidence:
  review_areas: [delivery, runtime]
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Distinguish archived development reviews from failed reads

## Summary

The closed Work Session and completed child evidence responses distinguish
verified unsupported review detail from evidence that failed to load.

## Classification

Owner maintenance of the existing read-only Delivery history path.

## Ownership

OOS classifies the read. Governance defines support. The Console renders
the optional counts. WGCF retains the unmodified records and receipts.

## Root Cause

Two handoff shapes shared architecture version 3. The later contract
requires six additional fields. The reader collapsed the known earlier
shape and registry failures into the same unavailable state.

## Source Changes

Only the dev-integration closed reader checks the original handoff shape,
cutover, content digest, scope, custody, review, work start and closure.
Unproven or mixed failures remain visible. A partial result cannot certify
all checks. Ordinary artifact validation and decision paths still reject
unsupported inputs. No historical record is updated.

## Artifact And Deployment Evidence

Review the [display boundary](https://github.com/mfshaf7/security-architecture/blob/main/docs/reviews/components/2026-12-16-archived-development-reviews.md)
before local activation. Use the compatible Console reader first. Revert
the runtime bindings together to restore the previous display.

## Live Verification

Read-only candidate replay against the saved development records
distinguished archived reviews and readable controls. Tests cover altered
records, wrong callers, later timestamps, incomplete references and mixed
coverage. No session was opened or closed for this check.

## Follow-Up

Remove the development-only distinction when pre-release history is
retired. Retain any compatibility promised for released data.
