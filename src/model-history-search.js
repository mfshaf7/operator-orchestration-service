export const reviewStates = ["draft", "submitted", "under-review", "changes-required", "approved", "rejected", "withdrawn"];
export const implementationStates = ["not-started", "implementing", "applied", "failed"];
export const operationStates = ["queued", "running", "awaiting-account", "retryable", "unknown", "blocked", "completed", "cancelled", "rejected"];

export function isHistorySearch(value) {
  return typeof value === "string" && Array.from(value).length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function matchesHistorySearch(query, ...fields) {
  return !query || fields.some(field => typeof field === "string" && field.toLowerCase().includes(query));
}
