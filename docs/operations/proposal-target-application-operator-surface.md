# Proposal Target Application Operator Surface

This is the primary OOS operator surface for applying one accepted Workspace
Proposal routed to `prototype` into a target-owned Workspace Prototype Studio
capture. The workflow coordinates an exact reviewed Git change, verifies the
human-reviewed merge and owner bytes, then records the Studio receipt and
target backlink on the canonical Proposal.

The capability is source-activated only for the `dev-integration` profile after
Security work item `#1235` approved the repaired exact revisions. Platform work
item `#1236` still must commission the runtime, deliver its dedicated
repository-scoped credential, and prove the composed loopback path before an
operator can use it. A prepared or merged Studio branch alone is not a
completed Proposal application; success requires the final Proposal
acknowledgement.

## API Sequence

Before starting a prepared handoff, the authenticated Console requests
GET /v1/proposal-target-applications/{application_id}?check=proposal using
its stable application ID. Continue an existing review only for the same
proposal, version and handoff packet. Only a matching **not-started**
response confirms a ready proposal with no application. A timeout, denial,
missing result or different application ID leaves Start unavailable.
Retry checks status without submitting. Ordinary GET retains its previous
caller-bound behavior. The first write checks for another application under
the transaction lock. Existing retry and cancellation identities still apply.

1. `POST /v1/proposal-target-applications/preparations` with one `proposal_id`.
   OOS derives the public Prototype identity as `prototype:proposal-<number>`
   and reads the current Proposal and Prototype Studio authority without
   mutation. An unresolved repository gate stops here.
2. `POST /v1/proposal-target-applications` with the exact returned Proposal
   and target bindings plus operator approval, session, execution,
   correlation, and idempotency identities.
3. `POST /v1/proposal-target-applications/{application_id}/continue` to prepare
   the two bounded Studio capture files and open or reconcile the deterministic
   review. The returned `review-required` state names the exact review.
4. After the human identity approves and merges that exact head, call
   `continue` again. OOS verifies checks, ancestry, merged bytes, Studio
   readback, and target receipt before mutating the Proposal handoff to
   `applied`.
5. `GET /v1/proposal-target-applications/{application_id}` returns the current
   caller-bound projection for refresh and recovery.

`cancel` closes an unmerged review. If a merge won the race, cancellation
reconciles and completes the application instead of reporting false
cancellation. A retained prepared branch is reported explicitly for cleanup.

If target authority changes before any source files or review exist, retrying
the frozen application returns `proposal_target_authority_stale`. Cancel that
application, prepare the current authority again, and resubmit the same
deterministic application identity. OOS permits this restart only when the
cancelled record has no preparation, review, target result, Proposal
acknowledgement, or canonical mutation and every command field except the
target authority binding is unchanged. Prepared, reviewed, completed, and
otherwise conflicting applications remain immutable and fail closed.

## Boundaries And Recovery

- Prototype Studio exclusively owns the capture record and target receipt.
- OOS owns orchestration state, GitHub review coordination, the final Proposal
  acknowledgement, and the Console-facing workflow projection.
- Prototype Studio is public. OOS sends it only generated Proposal and
  application identities, opaque canonical refs, digests, timestamps, and
  enumerated route or custody posture. Operator identity, Proposal title/body,
  names, objectives, rationales, custody owner/source refs, correlation ids,
  and idempotency text remain inside OOS and never enter the public branch.
- Repository creation remains owned by Repository Operation; this workflow
  only consumes its resolved Proposal gate.
- The capture remains `exploring` and `captured`. It does not run Prototype
  Landing, update `prototypes.yaml`, activate runtime, or mark the Proposal
  implemented.
- Exact replay returns the existing application. Conflicting application or
  idempotency identities fail closed, except for the explicit zero-mutation
  cancel-and-restart recovery above.
- The API rejects caller-selected Prototype names and identities; application
  and Prototype identities must match the Proposal number exactly.
- Transport and dependency failures retain the last durable phase. Retry the
  same `continue`; do not submit replacement evidence.

The synchronized target-owner contract is pinned by
`contracts/proposal-target-application/manifest.json`. Validate it with:

```bash
npm run validate:proposal-target-application-contracts
```

## Repository onboarding and use

Repository creation/linking verifies custody. Workspace Registry coordinates its
existing Intake decision, trusted source-control setup and active Inventory
promotion. A successful provider receipt alone cannot unlock project use.

Proposal repository resolution, repository-backed decisions/handoffs and Prototype
target preparation/publication recheck the existing current Inventory/WGCF
readiness authority. Unavailable, stale or incomplete onboarding blocks new use.
Original requests, historical receipts, cancellation and outcome recovery remain
available without replacement IDs or invented activation evidence.

Internal project sources additionally need exact current public provider readback
before the existing public Studio route can publish metadata. Private/internal,
archived, mismatched or unknown sources cannot use that publication route.
Private-capable Delivery retains its own approved source access and controls.
Repository onboarding does not grant private Studio import or model context export.
