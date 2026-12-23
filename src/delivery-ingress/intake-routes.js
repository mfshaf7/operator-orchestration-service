import { HttpError } from "../errors.js";

// The target adapters and their owner receipts remain the only path to an Epic.
// Persist source intent separately. A request ID is never a target receipt.
export function intakeRoutes({
  proposalWorkflowService: proposals,
  prototypeDeliveryApplicationService: prototypes,
  ideaService: ideas,
}) {
  return {
    proposal: {
      describe: (input) => proposals.describeHandoff(input),
      async apply(input, beforeApply, identity, row) {
        const result = await proposals.applyHandoff({
          ...input,
          correlationId: identity.correlationId,
          intake: { beforeApply, recover: row.status === "applying" },
        });
        return { target: result.receipt.target_record_ref, receipt: result.receipt.receipt_ref };
      },
    },
    prototype: {
      describe: (input) => prototypes.describeHandoff(input),
      async apply(input, beforeApply, identity) {
        const result = await prototypes.apply({ ...input, correlationId: identity.correlationId, beforeApply });
        return { target: result.target.record_ref, receipt: result.receipt.receipt_ref };
      },
    },
    idea: {
      describe: (input) => ideas.describeHandoff(input),
      async apply(input, beforeApply, identity, row) {
        const result = await ideas.consumeIdea({
          ...input,
          correlationId: identity.correlationId,
          intake: { beforeApply, version: row.source_version, recover: row.status === "applying" },
        });
        if (!result?.delivery_ref)
          throw new HttpError(409, "intake_changed", "Review the original idea before continuing.");
        return { target: result.delivery_ref, receipt: "oos://delivery-intake/requests/" + row.id };
      },
    },
  };
}
