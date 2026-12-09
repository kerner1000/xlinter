import type { ReportInput, RuleContext } from "./types.js";

/** Internal metadata consumed by the engine before it builds the public finding. */
export const prerequisiteFor = Symbol("prerequisiteFor");

/** A missing dependent file here means the failure interrupted the whole invocation. */
export function reportPrerequisite(
  ctx: Pick<RuleContext, "report">,
  dependentFile: string | undefined,
  input: ReportInput,
): void {
  const finding = { ...input, [prerequisiteFor]: dependentFile };
  ctx.report(finding);
}
