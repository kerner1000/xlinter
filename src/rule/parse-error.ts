import { getSystemErrorMap } from "node:util";
import {
  DeepNestingError,
  MultipleDocumentsError,
  TargetReadError,
  type DocParseError,
  type ReportInput,
} from "./types.js";

/** Prefer the system description because Node's message also includes the absolute path. */
export function describeReadError({ code, errno, message }: NodeJS.ErrnoException): string {
  const description = errno === undefined ? undefined : getSystemErrorMap().get(errno)?.[1];
  return description === undefined ? message : `${code}: ${description}`;
}

/** Only findings carry the prefix. Rules can catch the underlying error. */
export function targetReadMessage(detail: string): string {
  return `cannot read target: ${detail}`;
}

/**
 * Convert a DocParseError into a deterministic ERROR finding input. Malformed or unreadable
 * target content is always an error — never downgraded to instance severity or routed through
 * onUnobservable. An error that a plugin created without a file is reported at the root.
 */
export function parseErrorReport(e: DocParseError): ReportInput {
  const unreadable = e instanceof TargetReadError;
  const file = typeof e.file === "string" ? e.file : ".";
  return {
    kind: "parse-error",
    severity: "error",
    message: unreadable ? targetReadMessage(e.message) : `cannot parse target: ${e.message}`,
    locator: { file, ...(e.line !== undefined ? { line: e.line } : {}) },
    remediation: unreadable
      ? "Make the file readable (check its permissions, or where it points if it is a symlink), " +
        "or exclude it from the rule's targets."
      : e instanceof MultipleDocumentsError
        ? "Keep one document in the content the rule reads (remove the separator line); for a " +
          "YAML file that is meant to hold several documents, have the rule parse it as `yaml-multi`."
        : e instanceof DeepNestingError
          ? "Reduce the nesting in the file, or exclude it from the rule's targets."
          : "Fix the file's syntax; the rule cannot evaluate malformed content.",
  };
}
