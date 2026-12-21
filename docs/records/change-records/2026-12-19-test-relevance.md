---
security_evidence:
  review_areas: [delivery, runtime]
  findings: []
  risks: []
  workstreams: [WS-007]
---

# Check runtime files and workflow results directly

## Summary

- Date: 2026-12-19
- Short title: Verify image contents and isolate Studio test projects

## Classification

Repository validation maintenance. Delivery and runtime review covers the
validation job, test inputs and local conformance commands. No runtime API,
production credential, Dockerfile or deployment change.

## Ownership

Operator Orchestration Service owns the tests and build workflow. Studio,
Console and Control Fabric still supply their reviewed implementations.

## Root Cause

Text searches counted commented instructions as active. Several checks
accepted unrelated errors. Promotion and closure checks assumed that a
particular project would stay in the same phase indefinitely. A temporary
Console checkout also lacked the dependencies for its client.

## Source Changes

Check active build instructions and compare tracked files with both built
images in read-only containers without network access. The checks use the
normal image user and require no additional credentials. Exercise real Git
reviews in temporary Studio clones with a dedicated example. Use dependencies
from the supplied Console checkout after comparing lockfiles. Require specific
rejections and verify that closing a connection stops advice without applying
changes or writing a late response.

## Artifact And Deployment Evidence

Local test images only. No release or live deployment.

## Live Verification

Both local image checks matched the tracked sources and detected a changed
file. The local isolated workflow exercises covered promotion, retirement,
reopening and transfer. Deliberately returning an unrelated exception or
applying a change after disconnect failed the corresponding checks.
These runs do not certify the hosted validation job or deployed services.

## Follow-Up

Review the runtime folder selection when contract packaging changes. Keep
the Studio revision and reviewed Console dependencies current when changing
the workflow checks.
