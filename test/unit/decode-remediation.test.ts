import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { runFixtureCase, runRuleOnDir } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/nodes/fixtures/", import.meta.url);
const path = "$.spec.valuesContent";
const tableOptions = nodeTableRule.meta.optionsSchema.parse({
  parse: "yaml", decode: { path, as: "yaml" }, select: "$.services[*]", key: "$.name",
});

async function check(rule: typeof nodesRule | typeof nodeTableRule, name: string) {
  const dir = fileURLToPath(new URL(`invalid/${name}`, fixtures));
  const result = rule === nodesRule
    ? (await runFixtureCase(nodesRule, dir)).result
    : await runRuleOnDir(nodeTableRule, dir, tableOptions);
  return result.findings;
}

describe("embedded document remediation", () => {
  it.each([nodesRule, nodeTableRule])("$type explains a missing carrier", async (rule) => {
    expect(await check(rule, "decode-target-missing")).toMatchObject([{
      kind: "absence", severity: "error", locator: { file: "traefik.yaml" },
      message: `decode path ${path} matched no node`,
      expected: `a string node at ${path}`, found: "no match",
      remediation: expect.stringContaining("add a string containing YAML or correct decode.path"),
    }]);
  });

  it.each([nodesRule, nodeTableRule])("$type explains a non-string carrier", async (rule) => {
    expect(await check(rule, "decode-target-not-string")).toMatchObject([{
      kind: "mismatch", severity: "error",
      locator: { file: "traefik.yaml", docPath: path, line: 4, column: 5 },
      message: `decode target ${path} is not a string`,
      expected: "a string scalar to parse", found: "object",
      remediation: expect.stringContaining("use a string containing YAML or point decode.path"),
    }]);
  });

  it.each(["decode-optional-missing", "decode-block-scalar"])("accepts %s", async (name) => {
    const dir = fileURLToPath(new URL(`valid/${name}`, fixtures));
    const { result, problems } = await runFixtureCase(nodesRule, dir);
    expect(problems).toEqual([]);
    expect(result.findings).toEqual([]);
  });
});
