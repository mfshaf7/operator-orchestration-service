import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { addConsoleSourceProjectionMedia } from "./console_source_authority_openapi_tools.mjs";
import { upsertOpenApiComponent, upsertOpenApiPath } from "./openapi_component_sync_tools.mjs";
import {
  projectCanonicalSchemaForOpenApi,
} from "./orchestration_openapi_schema_tools.mjs";
import {
  PROPOSAL_OPENAPI_SCHEMA_BINDINGS,
} from "./proposal_openapi_schema_tools.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const openApiPath = path.join(repoRoot, "docs", "api", "openapi.json");
const contractRoot = path.join(repoRoot, "contracts", "proposal-workflow");
const externalRefMap = Object.fromEntries(
  PROPOSAL_OPENAPI_SCHEMA_BINDINGS.flatMap(
    ({ canonicalFilename, componentName }) => {
      const schema = JSON.parse(
        readFileSync(path.join(contractRoot, canonicalFilename), "utf8"),
      );
      return [
        [canonicalFilename, componentName],
        [schema.$id, componentName],
      ];
    },
  ),
);

const original = readFileSync(openApiPath, "utf8");
const spec = JSON.parse(original);
let synchronized = original;

for (const { canonicalFilename, componentName } of
  PROPOSAL_OPENAPI_SCHEMA_BINDINGS) {
  const canonicalSchema = JSON.parse(
    readFileSync(path.join(contractRoot, canonicalFilename), "utf8"),
  );
  const projected = projectCanonicalSchemaForOpenApi({
    canonicalFilename,
    canonicalPath: `contracts/proposal-workflow/${canonicalFilename}`,
    canonicalSchema,
    componentName,
    externalRefMap,
    existingSchema: spec.components.schemas[componentName],
  });
  synchronized = upsertOpenApiComponent(
    synchronized,
    componentName,
    projected,
  );
}

const resolutionPath = structuredClone(spec.paths["/v1/proposals/{proposal_id}/commands"]);
const resolutionExample = JSON.parse(readFileSync(path.join(contractRoot, "repository-resolution.schema.json"), "utf8")).example;
resolutionPath.post.operationId = "resolveProposalRepositoryGate";
resolutionPath.post.summary = "Resolve a pending Proposal Repository gate from successful custody evidence";
resolutionPath.post.description = "Console-only, caller-bound resolution consumes the exact successful retained Repository custody receipt. It preserves Disposition, applies optimistic source guards, journals an immutable typed resolution, and supports same-request replay and interrupted acknowledgement recovery. It does not admit inventory or apply the downstream handoff.";
resolutionPath.post["x-oos-primary-caller"] = "governance-operations-console";
resolutionPath.post.requestBody = { required: true, description: "Current accepted Proposal source, exact successful custody receipt, and operator-reviewed resolution notes. Retain identical inputs for interrupted acknowledgement replay.", content: { "application/json": { schema: { $ref: "#/components/schemas/ProposalRepositoryResolutionV1" }, example: resolutionExample } } };
synchronized = upsertOpenApiPath(synchronized, "/v1/proposals/{proposal_id}/repository-resolution", resolutionPath);
const readinessPath = structuredClone(resolutionPath);
const readinessSelection = {
  source: { record_ref: resolutionExample.source.record_ref, record_version: resolutionExample.source.record_version, status: "accepted" },
  custody_request_id: resolutionExample.custody_request_id, custody_receipt_ref: resolutionExample.custody_receipt_ref,
};
const selectionProperties = {
  source: { type: "object", additionalProperties: false, required: ["record_ref", "record_version", "status"], properties: {
    record_ref: { type: "string" }, record_version: { type: "string" }, status: { const: "accepted" },
  } },
  custody_request_id: { type: "string" }, custody_receipt_ref: { type: "object", additionalProperties: false,
    required: ["uri", "digest"], properties: { uri: { type: "string" }, digest: { type: "string" } } },
};
readinessPath.post.operationId = "checkProposalRepositoryReadiness";
readinessPath.post.summary = "Check whether the selected repository can satisfy the current Proposal route";
readinessPath.post.description = "Explicit operator preflight for the exact pending gate. Reuses the normal owner readiness evaluation and route policy without recording a Proposal decision or applying handoff.";
readinessPath.post.requestBody = { required: true, description: "Accepted Proposal version and exact retained repository custody evidence.", content: { "application/json": {
  schema: { type: "object", additionalProperties: false, required: Object.keys(selectionProperties), properties: selectionProperties },
  example: readinessSelection,
} } };
const readinessResultProperties = { schema_version: { const: 1 }, ready: { const: true }, proposal_id: { type: "string" },
  record_version: { type: "string" }, custody_request_id: selectionProperties.custody_request_id, custody_receipt_ref: selectionProperties.custody_receipt_ref };
delete readinessPath.post.responses["201"];
readinessPath.post.responses["200"] = { description: "This exact selection passed current owner readiness.", content: { "application/json": {
  schema: { type: "object", additionalProperties: false, required: Object.keys(readinessResultProperties), properties: readinessResultProperties },
  example: { schema_version: 1, ready: true, proposal_id: resolutionExample.proposal_id, record_version: readinessSelection.source.record_version,
    custody_request_id: readinessSelection.custody_request_id, custody_receipt_ref: readinessSelection.custody_receipt_ref },
} } };
synchronized = upsertOpenApiPath(synchronized, "/v1/proposals/{proposal_id}/repository-readiness", readinessPath);

synchronized = upsertOpenApiComponent(synchronized, "ProposalReadSnapshotV1", {
  type: "object", additionalProperties: false,
  required: ["schema_version", "workflow_id", "projection", "history"],
  properties: { schema_version: { type: "integer", const: 1 }, workflow_id: { type: "string", const: "proposal-read-snapshot" },
    projection: { $ref: "#/components/schemas/ProposalWorkflowProjectionV1" },
    history: { $ref: "#/components/schemas/ProposalWorkflowHistoryV1" }, created_at:{oneOf:[{type:"string",format:"date-time"},{type:"null"}]} },
});
const historyHeader = { in: "header", name: "X-Proposal-History", required: false, schema: {type:"string", enum:["snapshot"]},
  description: "Bind pages of at most 100 visible events to this caller, record version and activity reading. A fresh first page always checks current activity." };
const historyPath = structuredClone(spec.paths["/v1/proposals/{proposal_id}/history"]);
historyPath.get.parameters = [...historyPath.get.parameters.filter(p => p.name !== historyHeader.name), historyHeader];
historyPath.get.responses["409"] = {description:"History changed. Reopen the record and start from its first page."};
synchronized = upsertOpenApiPath(synchronized, "/v1/proposals/{proposal_id}/history", historyPath);
const projectionPath = structuredClone(spec.paths["/v1/proposals/{proposal_id}/projection"]);
projectionPath.get.parameters = [...projectionPath.get.parameters.filter(p => p.name !== "include_history" && p.name !== historyHeader.name), historyHeader,
  { in: "query", name: "include_history", required: false, schema: { type: "boolean", default: false },
    description: "Return the projection and original first history page from one fresh owner record/event scan." }];
projectionPath.get.responses["200"].content["application/json"].schema = {
  oneOf: [{ $ref: "#/components/schemas/ProposalWorkflowProjectionV1" }, { $ref: "#/components/schemas/ProposalReadSnapshotV1" }],
};
projectionPath.get.responses["200"].content["application/json"].example = spec.components.schemas.ProposalWorkflowProjectionV1.example;
projectionPath.get.responses["200"].content["application/vnd.mfshaf7.console-source-projection+json"] = {
  schema: { $ref: "#/components/schemas/ConsoleSourceProjectionV1" },
};
synchronized = upsertOpenApiPath(synchronized, "/v1/proposals/{proposal_id}/projection", projectionPath);

const registerSchema=JSON.parse(readFileSync(path.join(contractRoot,"register-result.schema.json"),"utf8"));
const registerPath=structuredClone(spec.paths["/v1/ideas"]);
registerPath.get.operationId="readProposalRegister";
registerPath.get.summary="Read a bounded Proposal register page";
registerPath.get.description="Search and workflow or ingress filters cover the source backlog through continuation. Each request scans up to 100 rows. At a gap between IDs, verify the preceding position before continuing. By default pages return at most 25 summaries with short text excerpts after full-text matching. A count window uses one 100-record page and returns no rows. source_total counts the unfiltered source inventory. Standard register pages verify linked Delivery root status. If linked coverage can change a filtered result or counts, the read returns unavailable. The overview skips that read and detailed Proposal text, retaining source posture and attention facts. Verify the matching journal receipt for persisted repository acknowledgements on rows and whenever it can change counts. Read a selected source snapshot before workflow review.";
registerPath.get.parameters=[
 {in:"query",name:"first",required:false,description:"First unfiltered page size. Omit on cursor, search, filter and view requests. Use next_cursor for the next row page.",schema:{type:"string",enum:["25","50","100"]}},
 {in:"header",name:"X-Proposal-Counts",required:false,description:"With first, include counts for up to 100 proposals in the same read. Follow counts_next_cursor with view=summary until complete. On a search continuation, only omits rows. Unverifiable totals are unavailable.",schema:{type:"string",enum:["only","include"]}},
 {in:"query",name:"query",required:false,description:"Send up to 200 UTF-16 units of original search text. Search complete proposal text, triage and decision notes, displayed status and source labels, identity, route and repository metadata across the backlog.",schema:{type:"string",maxLength:200,default:""}},
 {in:"query",name:"status",required:false,description:"Read-only workflow posture filter; not a lifecycle mutation.",schema:{...registerSchema.properties.selector.properties.status,type:"string",default:"all"}},
 {in:"query",name:"ingress",required:false,description:"Filter the recorded source kind.",schema:{...registerSchema.properties.selector.properties.ingress,type:"string",default:"all"}},
 {in:"query",name:"cursor",required:false,description:"Continuation for the same view, search and filters. A changed inventory requires refresh.",schema:{type:"string",maxLength:600}},
 {in:"query",name:"view",required:false,description:"overview reads unfiltered attention and handoff metadata. summary returns additive status counts for the search and ingress scope with status set to all. Read each summary continuation before showing a complete count. search returns up to 100 matches with all-status counts per source window. digest returns lifecycle counts and up to 100 overview records for actions, handoffs, requests and the first two examples.",schema:{type:"string",enum:["overview","summary","digest","search"]}},
];
registerPath.get.responses["200"].content["application/json"]={schema:{$ref:"#/components/schemas/ProposalRegisterV1"},example:registerSchema.example};
synchronized=upsertOpenApiPath(synchronized,"/v1/proposals/register",addConsoleSourceProjectionMedia(registerPath,"get"));

const overviewSchema=JSON.parse(readFileSync(path.join(contractRoot,"overview-result.schema.json"),"utf8"));
const overviewPath={get:structuredClone(registerPath.get)};
overviewPath.get.operationId="readProposalOverview";
overviewPath.get.summary="Read Console Proposal totals or one matching page";
overviewPath.get.description="Dedicated Console caller only. Start with workspace. Send its revision for moves, handoffs and attachments. Requests use a status-bound cursor. A conflict requires a fresh read.";
overviewPath.get.parameters=Object.entries({
  view:{enum:["workspace","moves","requests","handoffs","attachments"]},
  revision:{format:"uuid"},limit:{pattern:"^([1-9][0-9]?|100)$"},offset:{pattern:"^(0|[1-9][0-9]{0,8})$"},
  query:{maxLength:512},labels:{description:"Comma-separated matching move states."},
  home:{maxLength:256},journal:{description:"Lifecycle journal revision, if present."},target:{enum:["delivery","prototype"]},
  cursor:{maxLength:128},status:{enum:["attention","all","confirmation","resolved","repository"]},
  ids:{description:"Up to 50 comma-separated custody request IDs."}
}).map(([name,schema])=>({in:"query",name,required:name==="view",schema:{type:"string",...schema}}));
overviewPath.get.responses["200"].content["application/json"]={schema:{$ref:"#/components/schemas/ProposalOverviewV1"},example:overviewSchema.example};
overviewPath.get.responses["409"]={description:"Proposal or journal changed. Refresh the overview."};
synchronized=upsertOpenApiPath(synchronized,"/v1/proposals/overview",addConsoleSourceProjectionMedia(overviewPath,"get"));

if (process.argv.includes("--check")) {
  if (synchronized !== original) {
    console.error(
      "ERROR: Proposal OpenAPI schemas are not synchronized; run npm run sync:proposal-openapi-schemas",
    );
    process.exit(1);
  }
  console.log("Proposal OpenAPI schemas are synchronized");
} else {
  writeFileSync(openApiPath, synchronized, "utf8");
  console.log("synchronized Proposal OpenAPI schemas");
}
