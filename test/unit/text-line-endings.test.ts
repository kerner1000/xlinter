import { describe, expect, it } from "vitest";
import { textRule } from "../../src/rules/text/rule.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";

/**
 * Line endings are built here rather than in fixture files, because a checkout
 * with `core.autocrlf` rewrites them.
 */

async function runText(content: string, options: Record<string, string[]>) {
  const root: TargetRoot = { absPath: "/virtual", kind: "repo" };
  const target: Target = {
    absPath: "/virtual/file.txt",
    relPath: "file.txt",
    root,
    nodeType: "file",
  };
  const entry: ResolvedRuleEntry = {
    id: "test/text",
    type: "text",
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: "/virtual/.xlinter.yaml",
    include: ["*.txt"],
  };
  const base = realServices();
  const services = { ...base, fs: { ...base.fs, readText: async () => content } };
  const { findings } = await runInstanceForTesting(
    textRule, entry, textRule.meta.optionsSchema.parse(options), root, [target], services,
  );
  return findings.map(({ kind, locator, found }) => ({ kind, line: locator.line, found }));
}

const absent = [{ kind: "absence", line: undefined, found: "no match" }];
const blankAt = (line: number) => [{ kind: "forbidden", line, found: "" }];

describe("text patterns and the final line terminator", () => {
  it.each([
    ["LF", "only line\n"],
    ["CRLF", "only line\r\n"],
    ["no terminator", "only line"],
    ["lone CR", "only line\r"],
  ])("sees no blank line after the last line: %s", async (_label, content) => {
    expect(await runText(content, { forbidMatch: ["^$"] })).toEqual([]);
    expect(await runText(content, { requireMatch: ["^$"] })).toEqual(absent);
  });

  it.each([
    ["LF", "first\n\n", 2],
    ["CRLF", "first\r\n\r\n", 2],
    ["mixed", "first\r\nsecond\n\r\n", 3],
    ["only a newline", "\n", 1],
    ["empty file", "", 1],
  ])("reports a blank last line where it is: %s", async (_label, content, line) => {
    expect(await runText(content, { forbidMatch: ["^$"] })).toEqual(blankAt(line));
    expect(await runText(content, { requireMatch: ["^$"] })).toEqual([]);
  });

  it("still matches the last line with and without a terminator", async () => {
    for (const content of ["first\nlast", "first\nlast\n", "first\r\nlast\r\n"]) {
      expect(await runText(content, { forbidMatch: ["^last$"] })).toEqual([
        { kind: "forbidden", line: 2, found: "last" },
      ]);
    }
  });
});
