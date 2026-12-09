import type { DocParseError, ReportInput } from "./types.js";

/**
 * Convert a DocParseError into a deterministic ERROR finding input. Malformed target
 * content is always an error — never downgraded to instance severity or routed through
 * onUnobservable.
 */
export function parseErrorReport(e: DocParseError): ReportInput {
  return {
    kind: "parse-error",
    severity: "error",
    message: `cannot parse target: ${e.message}`,
    locator: { file: e.file, ...(e.line !== undefined ? { line: e.line } : {}) },
    remediation: "Fix the file's syntax; the rule cannot evaluate malformed content.",
  };
}
