import {
  DocParseError,
  type DocFormat,
  type RuleContext,
  type Target,
} from "../../rule/types.js";
import { parseErrorReport } from "../../rule/parse-error.js";
import { reportPrerequisite } from "../../rule/prerequisite.js";
import type { StructuredDoc } from "../../structured/doc.js";

/**
 * Parse a structured target, reporting a `parse-error` finding instead of throwing
 * `DocParseError` so later targets in the same rule instance are still checked. `dependents`
 * lists other files that cannot be checked without this one.
 */
export async function readDocOrReport(
  ctx: Pick<RuleContext<unknown>, "readDoc" | "report">,
  target: Target,
  format: DocFormat,
  dependents: readonly string[] = [],
): Promise<StructuredDoc | undefined> {
  try {
    return await ctx.readDoc(target, format);
  } catch (e) {
    if (!(e instanceof DocParseError)) throw e;
    reportPrerequisite(ctx, dependents, parseErrorReport(e));
    return undefined;
  }
}
