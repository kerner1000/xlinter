import ignoreFactory, { type Options } from "ignore";
import { XlinterConfigError } from "./types.js";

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

export function validatePatterns(patterns: unknown, file: string, path: string): void {
  // The rule's options schema owns shape errors in scope.include and scope.exclude.
  if (!Array.isArray(patterns)) return;
  for (const [index, pattern] of patterns.entries()) {
    if (typeof pattern === "string" && !canCompilePattern(pattern)) {
      throw XlinterConfigError.single(`cannot compile pattern ${JSON.stringify(pattern)}`, {
        file, path: `${path}.${index}`,
      });
    }
  }
}

export function validateScope(scope: unknown, file: string, path: string): void {
  if (typeof scope !== "object" || scope === null) return;
  if ("include" in scope) validatePatterns(scope.include, file, `${path}.include`);
  if ("exclude" in scope) validatePatterns(scope.exclude, file, `${path}.exclude`);
}
