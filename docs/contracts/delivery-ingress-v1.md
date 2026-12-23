# Delivery Ingress Contract V1

## Purpose

Define one OOS-owned application boundary for source records entering Workspace
Delivery ART. Proposal and Prototype preserve their own source truth and packet
formats; neither source writes Delivery directly.

## Contract Artifacts

- `contracts/delivery-ingress/application-envelope.schema.json` binds one
  source kind, record version, packet, resolved custody posture, operator, and
  deterministic ingress identity to the fixed Delivery target.
- `contracts/delivery-ingress/target-application-result.schema.json` records
  the one created or reused Delivery Epic, reciprocal source backlink, and
  OOS-owned receipt.
- `contracts/delivery-ingress/manifest.json` records source-class activation
  state and invariants.
- `contracts/delivery-ingress/prototype-delivery-packet.schema.json` and
  `prototype-ingress-readiness-receipt.schema.json` are the digest-pinned
  Prototype Studio and WGCF contracts consumed by OOS.
- `contracts/delivery-ingress/prototype-application-request.schema.json`,
  `prototype-application-event.schema.json`, and
  `prototype-application-result.schema.json` define authenticated application,
  immutable target evidence, and the backend-derived read projection.

## Source Classes

Proposal and Prototype submit a versioned request through
`POST /v1/delivery-intake/requests`. OOS records the request without applying
the target. A separate `POST /v1/delivery-intake/decisions` with action
`accept` authorizes the target application. A decline or a sender withdrawal
closes only that request. Original packets and existing Epics remain intact.

`prototype` is live through the authenticated Prototype Delivery application
routes. Its envelope requires a baseline-approved source version, packet
digest, objective, included and excluded scope, remaining work, baseline
identity, evidence references, and resolved source custody. OOS validates the
exact packet identity, obtains a durable WGCF allow receipt, and creates or
reuses one Delivery Epic. The Console remains a separate projection client.

## Identity And Idempotency

The ingress identity is derived from source kind, source record reference,
packet reference, and the fixed Delivery target. It does not depend on a
client-selected target lane. A stale or substituted identity is rejected before
an adapter runs.

The source workflow retains its stable application identifier and source
version precondition. Prototype application identity is derived from source
record, packet reference, packet digest, and the fixed Delivery target. A
structured target marker binds the Delivery Epic to that identity, packet,
baseline, operator decision, and WGCF receipt. Target adapters create or reuse
exactly one Delivery Epic and confirm its reciprocal source backlink before OOS
returns target application evidence.

## Custody And Authority

Only resolved `existing-repo` or `new-repo-required` custody, or explicitly
`not-required` `platform-internal` or `non-source-work` custody, can enter the
application boundary. Pending repository custody is not an application input.

OOS owns target mutation and the target receipt. Source systems own their
records and packets. WGCF owns Prototype ingress readiness and has no target
mutation authority. The Console remains an invoking and projection client; it
does not gain canonical write authority.

The private work volume stores requests and decisions. OpenProject remains
authoritative for Epics and target evidence, WGCF for readiness. Source locks
and a unique open request serialize decisions within the installation. The
original application identity protects a retry after interruption. This
design assumes a single writable installation with local locking semantics.

## Fail-Closed Boundary

The neutral service rejects malformed envelopes, mismatched deterministic
identity, unsupported source adapters, source/runtime-context mismatch, and a
target result without a confirmed source backlink. Prototype application also
rejects packet identity drift, caller/operator mismatch, WGCF denial, malformed
or mismatched readiness evidence, duplicate targets, conflicting target
markers, duplicate trusted events, and invalid receipt custody.

## Operator Surface

[Delivery Intake](../operations/delivery-workflow-operator-surface.md#review-incoming-work-in-delivery-intake)
describes the supported actions, submission compatibility routes, recovery and
rollback. Previous POST clients must consume a 202 request response and wait for
the decision. GET on a Prototype application continues to read the actual receipt.
