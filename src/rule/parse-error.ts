import { TargetReadError, type DocParseError, type ReportInput } from "./types.js";

/**
 * Convert a DocParseError into a deterministic ERROR finding input. Malformed or unreadable
 * target content is always an error — never downgraded to instance severity or routed through
 * onUnobservable.
 */
export function parseErrorReport(e: DocParseError): ReportInput {
  const unreadable = e instanceof TargetReadError;
  return {
    kind: "parse-error",
    severity: "error",
    message: `cannot ${unreadable ? "read" : "parse"} target: ${e.message}`,
    locator: { file: e.file, ...(e.line !== undefined ? { line: e.line } : {}) },
    remediation: unreadable
      ? "Make the file readable (check its permissions, or where it points if it is a symlink), " +
        "or exclude it from the rule's targets."
      : "Fix the file's syntax; the rule cannot evaluate malformed content.",
  };
}
