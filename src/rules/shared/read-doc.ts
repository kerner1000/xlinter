import {
  DocParseError,
  type DocFormat,
  type RuleContext,
  type Target,
} from "../../rule/types.js";
import { parseErrorReport } from "../../rule/parse-error.js";
import type { StructuredDoc } from "../../structured/doc.js";

/**
 * Parse a structured target, reporting a `parse-error` finding instead of throwing
 * `DocParseError` so later targets in the same rule instance are still checked.
 */
export async function readDocOrReport(
  ctx: Pick<RuleContext<unknown>, "readDoc" | "report">,
  target: Target,
  format: DocFormat,
): Promise<StructuredDoc | undefined> {
  try {
    return await ctx.readDoc(target, format);
  } catch (e) {
    if (!(e instanceof DocParseError)) throw e;
    ctx.report(parseErrorReport(e));
    return undefined;
  }
}
