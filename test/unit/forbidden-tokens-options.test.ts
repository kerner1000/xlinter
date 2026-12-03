import { describe, expect, it } from "vitest";
import { forbiddenTokensRule } from "../../src/rules/forbidden-tokens/rule.js";

/**
 * `parse` and `select` only work together. The fixture harness rejects
 * invalid options before running a case, so the rejections are pinned here;
 * the engine turns them into a config error (exit 2).
 */
describe("forbidden-tokens options", () => {
  const schema = forbiddenTokensRule.meta.optionsSchema;

  it.each([
    ["parse without select", { tokens: ["x"], parse: "json" }, "parse requires select"],
    ["select without parse", { tokens: ["x"], select: "$" }, "select requires parse"],
  ])("rejects %s", (_label, options, message) => {
    const result = schema.safeParse(options);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.message)).toEqual([
      expect.stringContaining(message),
    ]);
  });

  it.each([
    ["neither (raw-text scan)", { tokens: ["x"] }],
    ["both (structured scan)", { tokens: ["x"], parse: "json", select: "$" }],
  ])("accepts %s", (_label, options) => {
    expect(schema.safeParse(options).success).toBe(true);
  });
});
