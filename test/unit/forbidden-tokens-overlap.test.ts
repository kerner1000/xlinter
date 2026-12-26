import { describe, expect, it } from "vitest";
import { forbiddenTokensRule } from "../../src/rules/forbidden-tokens/rule.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";

/**
 * Overlap and column-level assertions the fixture harness does not express:
 * exact hit columns after boundary-rejected prefixes/suffixes, non-overlapping
 * multiplicity, and stripAllowed interactions.
 */

async function runForbiddenTokens(
  relPath: string,
  content: string,
  rawOptions: Record<string, unknown>,
) {
  const options = forbiddenTokensRule.meta.optionsSchema.parse(rawOptions);
  const root: TargetRoot = { absPath: "/virtual", kind: "repo" };
  const target: Target = {
    absPath: `/virtual/${relPath}`,
    relPath,
    root,
    nodeType: "file",
  };
  const entry: ResolvedRuleEntry = {
    id: "test/forbidden-tokens",
    type: "forbidden-tokens",
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: "/virtual/.xlinter.yaml",
  };
  const base = realServices();
  const services = {
    ...base,
    fs: { ...base.fs, readText: async () => content },
  };
  return runInstanceForTesting(forbiddenTokensRule, entry, options, root, [target], services);
}

describe("forbidden-tokens overlapping matches after boundary rejection", () => {
  it("finds an overlapping match after a word-left rejection", async () => {
    const inv = await runForbiddenTokens("notes.txt", "foo---bar", {
      tokens: ["--"],
      boundary: "word-left",
    });
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.txt", line: 1, column: 5 },
    });
  });

  it("finds an overlapping match after a word left-boundary rejection", async () => {
    const inv = await runForbiddenTokens("notes.txt", "bfoo-foo-foo", {
      tokens: ["foo-foo"],
      boundary: "word",
    });
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.txt", line: 1, column: 6 },
    });
  });

  it("finds an overlapping match after a word right-boundary rejection", async () => {
    const inv = await runForbiddenTokens("notes.txt", "a-a-a- ", {
      tokens: ["a-a-"],
      boundary: "word",
    });
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.txt", line: 1, column: 3 },
    });
  });

  it("reports no finding when every overlapping candidate fails word boundaries", async () => {
    const inv = await runForbiddenTokens("notes.txt", "foo---bar", {
      tokens: ["--"],
      boundary: "word",
    });
    expect(inv.findings).toEqual([]);
  });

  it("finds the middle word-bounded overlap inside a longer run", async () => {
    const inv = await runForbiddenTokens("notes.txt", "foo----bar", {
      tokens: ["--"],
      boundary: "word",
    });
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.txt", line: 1, column: 5 },
    });
  });

  it("does not duplicate overlapping hits once a match is reported", async () => {
    const tripleDash = await runForbiddenTokens("notes.txt", "---", {
      tokens: ["--"],
      boundary: "word-left",
    });
    expect(tripleDash.findings.map((f) => f.locator.column)).toEqual([1]);

    const quadDash = await runForbiddenTokens("notes.txt", "----", {
      tokens: ["--"],
      boundary: "word-left",
    });
    expect(quadDash.findings.map((f) => f.locator.column)).toEqual([1, 3]);

    const tripleFoo = await runForbiddenTokens("notes.txt", "foo-foo-foo", {
      tokens: ["foo-foo"],
      boundary: "word",
    });
    expect(tripleFoo.findings.map((f) => f.locator.column)).toEqual([1]);

    const quadFoo = await runForbiddenTokens("notes.txt", "foo-foo-foo-foo", {
      tokens: ["foo-foo"],
      boundary: "word",
    });
    expect(quadFoo.findings.map((f) => f.locator.column)).toEqual([1, 9]);
  });

  it("preserves stripAllowed masking without re-triggering inside masked spans", async () => {
    const fullyMasked = await runForbiddenTokens("notes.txt", "bfoo-foo-foo", {
      tokens: ["foo-foo"],
      boundary: "word",
      stripAllowed: ["foo-foo"],
    });
    expect(fullyMasked.findings).toEqual([]);

    const prefixMasked = await runForbiddenTokens("notes.txt", "bfoo-foo-foo", {
      tokens: ["foo-foo"],
      boundary: "word",
      stripAllowed: ["bfoo-"],
    });
    expect(prefixMasked.findings).toHaveLength(1);
    expect(prefixMasked.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.txt", line: 1, column: 6 },
    });

    const earlierMasked = await runForbiddenTokens("notes.txt", "allowed-foo---bar", {
      tokens: ["--"],
      boundary: "word-left",
      stripAllowed: ["allowed-"],
    });
    expect(earlierMasked.findings).toHaveLength(1);
    expect(earlierMasked.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.txt", line: 1, column: 13 },
    });
  });

  it("finds overlapping matches in structured scans too", async () => {
    const inv = await runForbiddenTokens("notes.json", '{"note":"foo---bar"}', {
      tokens: ["--"],
      boundary: "word-left",
      parse: "json",
      select: "$",
    });
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "notes.json", docPath: "$" },
    });
  });
});
