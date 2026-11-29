---
security_evidence:
  review_areas:
    - identity
    - delivery
    - runtime
  workstreams:
    - WS-003
---

# Accept literal route folders in source editing

## Summary

The source editor can preserve standard bracketed Next.js route directories
through draft validation and exact source application.

## Classification

Broker owner maintenance for the shared Console source editor.
Landing Unit `source-editor-route-paths-broker`.

## Ownership

The Broker validates the retained source draft and invokes the Git source
executor. Console uses the same path shape in import and readback.

## Root Cause

The shared editor treated all brackets as invalid. A valid route folder could
appear in a repository tree while the import, draft and assistant validators
would reject it.

## Source Changes

Admit literal dynamic, catch-all and optional catch-all route directory
segments in the two authoring schemas and source-facing path checks. Git
writes use the existing exact managed worktree and approved manifest. Path
traversal, control directories, credentials and unapproved source effects
remain subject to the same restrictions.

## Artifact And Deployment Evidence

Regression tests compare both Broker schemas with assistant path checks and
prove exact real Git creation and replay of a bracketed route file.

## Live Verification

Rehearse the Broker and Console source versions together. Import a route file,
save and review the acknowledged draft, then read the same committed path
from the owner repository.

## Follow-Up

Roll back the source change through the usual release path. Retain drafts made
with the newer format for direct review if the preceding version must return.
