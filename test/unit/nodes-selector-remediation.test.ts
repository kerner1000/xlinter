import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/nodes/fixtures/invalid/", import.meta.url);
const directory = fileURLToPath(new URL("require-match", fixtures));
const root: TargetRoot = { absPath: directory, kind: "repo" };
const target: Target = {
  root, relPath: "config.yaml", absPath: join(directory, "config.yaml"), nodeType: "file",
};

async function checkOrder(before: string, after: string, select = "$") {
  const options = nodesRule.meta.optionsSchema.parse({
    parse: "yaml", select, assert: [{ path: "$.name", required: true }], order: [{ before, after }],
  });
  const { findings } = await runInstanceForTesting(
    nodesRule,
    {
      id: "local/sample", type: "nodes", enabled: true, onEmpty: "na", params: {},
      definedIn: join(directory, "case.yaml"),
    },
    options, root, [target], realServices(),
  );
  return findings;
}

describe("nodes selector remediation", () => {
  it("points to select when a required selection is empty", async () => {
    const { result } = await runFixtureCase(nodesRule, directory);
    expect(result.findings).toMatchObject([{
      kind: "absence", locator: { file: "config.yaml" },
      message: "selector $.service matched no node",
      expected: "at least one node at $.service", found: "no match",
      remediation: expect.stringContaining("correct select"),
    }]);
  });

  it.each([
    ["before", "$.service", "$.name"],
    ["after", "$.name", "$.service"],
  ])("points to the missing %s operand even when the assertion passes", async (operand, before, after) => {
    expect(await checkOrder(before, after)).toMatchObject([{
      kind: "absence", locator: { file: "config.yaml" },
      message: "order constraint: $.service matched no node",
      expected: "both order selectors match at least one node", found: "$.service: no match",
      remediation: expect.stringContaining(`correct the order entry's ${operand} selector`),
    }]);
  });

  it("still checks order when an optional selection is empty", async () => {
    expect(await checkOrder("$.name", "$.service", "$.other")).toMatchObject([
      { kind: "absence", message: "order constraint: $.service matched no node" },
    ]);
  });

  it("keeps the assertion advice for a wrong field value", async () => {
    const { result } = await runFixtureCase(nodesRule, fileURLToPath(new URL("wrong-value", fixtures)));
    expect(result.findings).toMatchObject([{ kind: "mismatch", remediation: nodesRule.meta.remediation }]);
  });
});
