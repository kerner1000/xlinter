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
  return contentOrReport(ctx, () => ctx.readDoc(target, format), dependents);
}

/** `readDocOrReport` for plain text. An empty file is `""`, so compare with `undefined`. */
export async function readTextOrReport(
  ctx: Pick<RuleContext<unknown>, "readText" | "report">,
  target: Target,
  dependents: readonly string[] = [],
): Promise<string | undefined> {
  return contentOrReport(ctx, () => ctx.readText(target), dependents);
}

async function contentOrReport<T>(
  ctx: Pick<RuleContext<unknown>, "report">,
  read: () => Promise<T>,
  dependents: readonly string[],
): Promise<T | undefined> {
  try {
    return await read();
  } catch (e) {
    if (!(e instanceof DocParseError)) throw e;
    reportPrerequisite(ctx, dependents, parseErrorReport(e));
    return undefined;
  }
}
