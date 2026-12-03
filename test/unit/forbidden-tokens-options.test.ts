import { describe, expect, it } from "vitest";
import { forbiddenTokensRule } from "../../src/rules/forbidden-tokens/rule.js";

describe("forbidden-tokens options", () => {
  const schema = forbiddenTokensRule.meta.optionsSchema;

  it("rejects select without parse", () => {
    const result = schema.safeParse({ tokens: ["x"], select: "$" });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.message)).toEqual(["select requires parse"]);
  });

  it.each([
    ["neither (raw-text scan)", { tokens: ["x"] }],
    ["parse without select (raw-text scan)", { tokens: ["x"], parse: "json" }],
    ["both (structured scan)", { tokens: ["x"], parse: "json", select: "$" }],
  ])("accepts %s", (_label, options) => {
    expect(schema.safeParse(options).success).toBe(true);
  });
});
