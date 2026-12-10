import type { ReportInput, RuleContext } from "./types.js";

/** Internal metadata consumed by the engine before it builds the public finding. */
export const prerequisiteFor = Symbol("prerequisiteFor");

/**
 * Report a failure that keeps other files from being checked. `dependents` lists those files
 * (root-relative); undefined means the failure ended the whole invocation, so any target may be
 * unchecked. A run narrowed to a dependent reports the failure even when it is located elsewhere.
 */
export function reportPrerequisite(
  ctx: Pick<RuleContext, "report">,
  dependents: readonly string[] | undefined,
  input: ReportInput,
): void {
  const finding = { ...input, [prerequisiteFor]: dependents };
  ctx.report(finding);
}
