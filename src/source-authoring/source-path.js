const fileSegment = /^[A-Za-z0-9._-]+$/;
const routeSegment = /^\[(?:\.\.\.)?[A-Za-z0-9_-]+\]$|^\[\[\.\.\.[A-Za-z0-9_-]+\]\]$/;

export function isEditorSourcePath(value) {
  if (typeof value !== "string" || !value || value.length > 240) return false;
  const segments = value.split("/");
  return segments.every((segment, index) => segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git" &&
    (fileSegment.test(segment) || index < segments.length - 1 && routeSegment.test(segment)));
}
