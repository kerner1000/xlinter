import { expect, it } from "vitest";
import { formatHuman } from "../../src/cli/formats/human.js";
import { formatJson } from "../../src/cli/formats/json.js";
import { aggregate } from "../../src/engine/aggregate.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";

async function check(expected: string, value: string) {
  const root = { absPath: "/virtual", kind: "repo" };
  const services = realServices();
  const invocation = await runInstanceForTesting(
    nodesRule,
    {
      id: "local/value", type: "nodes", enabled: true, onEmpty: "na",
      params: {}, definedIn: "/virtual/.xlinter.yaml",
    },
    nodesRule.meta.optionsSchema.parse({
      parse: "yaml", select: "$", assert: [{ path: "$.value", eq: expected }],
    }),
    root,
    [{ root, relPath: "data.yaml", absPath: "/virtual/data.yaml", nodeType: "file" }],
    { ...services, fs: { ...services.fs, readText: async () => JSON.stringify({ value }) } },
  );
  return aggregate([invocation], [], "error");
}

const hidden = "ok\u200b\u007f";
const visible = '"ok\\u200b\\u007f"';

it.each([
  [hidden, "ok", visible, '"ok"'],
  ["ok", hidden, '"ok"', visible],
  ["yes", "no", '"yes"', '"no"'],
])("shows the difference between %j and %j only in human output", async (expected, value, left, right) => {
  const result = await check(expected, value);
  const fields = { expected: JSON.stringify(expected), found: JSON.stringify(value) };
  expect(formatHuman(result).split("\n")).toContain(`    expected: ${left}  found: ${right}`);
  expect(result.findings).toMatchObject([fields]);
  expect(JSON.parse(formatJson(result)).findings).toMatchObject([fields]);
});

it("accepts identical values containing both characters", async () => {
  expect((await check(hidden, hidden)).findings).toEqual([]);
});
