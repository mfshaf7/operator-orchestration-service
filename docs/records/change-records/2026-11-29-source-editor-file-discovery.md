---
security_evidence:
  review_areas:
    - identity
    - delivery
    - runtime
  workstreams:
    - WS-003
---

# Keep source editor file discovery available

## Summary

The source editor can load eligible files from a repository containing a
tracked file outside its read policy.

## Classification

Broker owner maintenance observed during Epic #1384.
Landing Unit `source-editor-file-discovery`.

## Ownership

The Broker source executor owns file discovery and direct-read validation.
The Console editor displays only the source returned by that executor.

## Root Cause

The executor applied explicit read validation to every path returned by
Git. A tracked `.env.example` failed that validation and aborted the file
tree and unrelated individual file reads.

## Source Changes

Omit excluded paths during discovery. Apply the existing strict path policy
when an operator explicitly requests a file. Keep existing worktree, path,
symlink, and file-content checks.

## Artifact And Deployment Evidence

The real Git test tracks both ordinary files and `.env.example`. It verifies
the tree, the selected ordinary file, and rejection of a direct sensitive
path request. The same adapter was checked against the actual Broker worktree
that exposed the failure.

## Live Verification

After activation, open an eligible Broker source file through a Console
Work Session with valid source access and verify the original file tree loads.

## Follow-Up

The repair has no persistent state or data migration. Revert the source change
through the owning Broker release path if it regresses eligible discovery.
