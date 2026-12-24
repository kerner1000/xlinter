import type { Finding, RuleOutcome, Severity } from "../rule/types.js";

/**
 * Outcome derivation for one rule invocation. Order of precedence:
 * error finding > warn finding > skipped > na > pass.
 * `skipped` and `na` are distinct and both non-failing; a rule that reported
 * findings AND marked itself skipped still fails on its findings — observations
 * already made are never discarded.
 */
export function deriveOutcome(
  findings: readonly Finding[],
  flags: { skipped?: string | undefined; notApplicable?: string | undefined },
): RuleOutcome {
  if (findings.some((f) => f.severity === "error")) return "error";
  if (findings.some((f) => f.severity === "warn")) return "warn";
  if (flags.skipped !== undefined) return "skipped";
  if (flags.notApplicable !== undefined) return "na";
  return "pass";
}

/** Exit-code contribution: only error findings fail a run (warn under --fail-on warn). */
export function failsRun(
  findings: readonly Finding[],
  failOn: "error" | "warn",
): boolean {
  const bar: Severity[] = failOn === "warn" ? ["error", "warn"] : ["error"];
  return findings.some((f) => bar.includes(f.severity));
}
