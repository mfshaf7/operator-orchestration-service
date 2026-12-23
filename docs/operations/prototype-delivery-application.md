# Prototype Delivery Application

## Purpose

Apply one exact, baseline-approved Prototype packet to one Workspace Delivery
ART Epic after WGCF confirms readiness. OOS is the only target writer. This
workflow does not graduate the Prototype source record by itself; it returns the
durable target receipt that the Prototype owner can consume.

## Preconditions

- Prototype Studio emitted and committed the packet.
- The source lifecycle is `baseline-approved` and custody is resolved.
- The request uses the packet unchanged.
- Packet identity uses Studio/WGCF's declared ASCII-escaped canonical JSON,
  including Unicode work text. Generic ART/event UTF-8 digests are separate;
  rewriting the native packet digest or restricting text to ASCII is not recovery.
- The authenticated caller matches `operator_decision.operator_id`.
- WGCF and OpenProject configuration are available to OOS.

## Request and accept

Choose **Send to Delivery Intake** for the exact approved packet. The
compatibility route `POST /v1/delivery-ingress/prototype/applications`
returns the request (202). The source decision authorizes submission.
The baseline stays in Studio until the target receipt exists.

Use [Delivery Intake](delivery-workflow-operator-surface.md#review-incoming-work-in-delivery-intake)
for the separate decision. On acceptance OOS validates the exact identity,
checks existing markers, verifies WGCF permission and creates or reuses one
Epic. A trusted application event records the receipt. An interrupted write
must resume using the original packet and matching target evidence.

The target version is OpenProject's native lock version. A newly created Epic
can start at version `0`, which is retained in the event and returned receipt.

## Read

```text
GET /v1/delivery-ingress/prototype/applications/{application_id}
```

The read route returns the projection reconstructed from trusted OpenProject
evidence. It does not call WGCF, create a target, repair an incomplete write, or
advance the Prototype lifecycle.

## Bounded Failures

- `prototype_delivery_packet_identity_mismatch`: packet content, digest, id,
  and ref do not bind to the same source truth.
- `prototype_delivery_operator_binding_mismatch`: the application operator is
  not the authenticated caller.
- `prototype_delivery_readiness_denied`: WGCF rejected the exact packet.
- `prototype_delivery_application_conflict`: the deterministic identity is
  already bound to different input.
- `prototype_delivery_duplicate_targets` or
  `prototype_delivery_duplicate_events`: target evidence violates the
  one-target, one-event invariant.
- `wgcf_prototype_ingress_readiness_*`: WGCF configuration, availability, or
  returned evidence is invalid.

Do not work around these failures with direct OpenProject writes. Correct the
source packet or canonical backend evidence, then replay the same route.

## Replay And Recovery

An exact completed replay returns the original receipt without another WGCF
decision or OpenProject write. If target creation completed but event recording
did not, OOS reads readiness from the target marker and records only the missing
event. If the event write response was lost, OOS reads the trusted activity
before deciding whether the write failed.

## Custody

- Prototype packet: Workspace Prototype Studio
- readiness receipt: WGCF receipt ledger
- Delivery Epic and immutable target activity: OpenProject
- application logic and projection contract: OOS
- invoking UI and read presentation: Governance Operations Console

OOS owns no separate database for this workflow.
