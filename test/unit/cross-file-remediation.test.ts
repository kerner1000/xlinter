import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { crossFileRule } from "../../src/rules/cross-file/rule.js";
import { runRuleOnDir } from "../../src/testing/harness.js";

const fixture = fileURLToPath(new URL(
  "../../src/rules/cross-file/fixtures/invalid/right-value-ambiguous/",
  import.meta.url,
));

async function check(relation: string, value: string, select = "$.entries[*]") {
  const options = crossFileRule.meta.optionsSchema.parse({
    left: { file: "left.yaml", parse: "yaml", select: "$.item", value: "$.ref" },
    right: { file: "right.yaml", parse: "yaml", select, value },
    relation,
  });
  return (await runRuleOnDir(crossFileRule, fixture, options)).findings;
}

describe("cross-file declaration remediation", () => {
  it.each([
    ["eq", "exactly one scalar"],
    ["contains", "exactly one scalar"],
    ["memberOf", "at least one scalar"],
  ])("explains the missing declaration for %s", async (relation, required) => {
    expect(await check(relation, "$.missing")).toMatchObject([{
      kind: "absence",
      locator: { file: "right.yaml" },
      expected: `${required} at $.missing`,
      found: "no match",
      remediation: expect.stringContaining(required),
    }]);
  });

  it.each(["eq", "contains"])("points to the right selectors for ambiguous %s", async (relation) => {
    expect(await check(relation, "$.id")).toMatchObject([{
      kind: "other",
      locator: { file: "right.yaml", line: 2, docPath: "$.entries[0].id" },
      found: "2 scalars",
      remediation: expect.stringContaining("right.select"),
    }]);
  });

  it("accepts multiple declarations for memberOf", async () => {
    expect(await check("memberOf", "$.id")).toEqual([]);
  });

  it("keeps the comparison advice when the declaration is valid but differs", async () => {
    expect(await check("eq", "$.id", "$.entries[1]")).toMatchObject([{
      kind: "mismatch",
      locator: { file: "left.yaml" },
      remediation: crossFileRule.meta.remediation,
    }]);
  });
});
