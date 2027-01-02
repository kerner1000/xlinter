import ignoreFactory, { type Options } from "ignore";
import type { ConfigErrorDetail } from "./types.js";

/**
 * `ignore` compiles lazily. Probe each rule alone so an earlier match cannot hide it.
 * `.test` also compiles negations that `.ignores` may skip. Pass an array like the
 * real matchers do, since adding a single string would split it on newlines.
 */
export function canCompilePattern(pattern: string, options?: Options): boolean {
  try {
    ignoreFactory(options).add([pattern]).test("a");
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function collectPatternErrors(
  patterns: unknown,
  file: string,
  path: string,
  errors: ConfigErrorDetail[],
): void {
  // The rule's options schema owns shape errors in scope.include and scope.exclude.
  if (!Array.isArray(patterns)) return;
  for (const [index, pattern] of patterns.entries()) {
    if (typeof pattern === "string" && !canCompilePattern(pattern)) {
      errors.push({
        message: `cannot compile pattern ${JSON.stringify(pattern)}`,
        file,
        path: `${path}.${index}`,
      });
    }
  }
}

export function collectScopeErrors(
  scope: unknown,
  file: string,
  path: string,
  errors: ConfigErrorDetail[],
): void {
  if (typeof scope !== "object" || scope === null) return;
  if ("include" in scope) collectPatternErrors(scope.include, file, `${path}.include`, errors);
  if ("exclude" in scope) collectPatternErrors(scope.exclude, file, `${path}.exclude`, errors);
}
