import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";
import { runFixtureCase, runRuleOnDir } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/node-table/fixtures/", import.meta.url);

async function findingsFor(name: string) {
  const { result } = await runFixtureCase(nodeTableRule, fileURLToPath(new URL(name, fixtures)));
  return result.findings;
}

it.each([
  ["no-rows-error", {
    kind: "absence",
    message: "selector $.rules[*] matched no rows",
    locator: { file: "rules.yaml" },
    expected: "at least one row at $.rules[*]",
    found: "no rows",
    remediation: "Add a row that matches select or correct the select expression.",
  }],
  ["missing-row", {
    kind: "absence",
    message: 'expected row "absent-rule" not found',
    locator: { file: "alerts.yaml", nodeId: "absent-rule" },
    expected: 'a row with $.uid = "absent-rule"',
    found: "missing",
    remediation: "Add a row with the expected key or update the corresponding entry in rows.",
  }],
  ["closed-world-extra", {
    kind: "forbidden",
    message: 'unexpected row "surprise-rule" — the row set is closed',
    locator: { file: "alerts.yaml", docPath: "$.groups[0].rules[1]", line: 6, column: 9, nodeId: "surprise-rule" },
    expected: "one of: known-rule",
    found: "surprise-rule",
    remediation: "Remove the unexpected row or add its key to rows if it belongs in the table.",
  }],
] as const)("gives row set guidance for %s", async (name, finding) => {
  expect(await findingsFor(`invalid/${name}`)).toMatchObject([finding]);
});

it("allows an empty selection when onNoRows is pass", async () => {
  expect(await findingsFor("valid/no-rows-pass")).toEqual([]);
});

it("guides removal of present forbidden cells and accepts a missing cell", async () => {
  const dir = fileURLToPath(new URL("invalid/threshold-swap", fixtures));
  const options = nodeTableRule.meta.optionsSchema.parse({
    parse: "yaml",
    select: "$.groups[*].rules[*]",
    key: "$.uid",
    columns: { threshold: { path: "$.data[1].model.expression" } },
    rows: {
      "error-rate": {
        noDataState: { absent: true },
        "$.data[0].refId": { absent: true },
        threshold: { absent: true },
        missing: { absent: true },
      },
    },
  });
  const { findings } = await runRuleOnDir(nodeTableRule, dir, options);
  const cell = { kind: "forbidden", expected: "absent" };
  const row = { file: "alerts.yaml", nodeId: "error-rate" };
  const selectorAdvice = "Remove the matching value from this row or correct the selector so it matches no nodes.";
  expect(findings).toMatchObject([
    {
      ...cell,
      locator: { ...row, docPath: "$.groups[0].rules[0].noDataState", line: 5, column: 22 },
      found: '"OK"',
      remediation: selectorAdvice,
    },
    {
      ...cell,
      locator: { ...row, docPath: "$.groups[0].rules[0].data[0].refId", line: 7, column: 20 },
      found: '"A"',
      remediation: selectorAdvice,
    },
    {
      ...cell,
      locator: { ...row, docPath: "$.groups[0].rules[0].data[1].model.expression", line: 12, column: 27 },
      found: '"$B >= 10"',
      remediation: "Remove the matching value or correct the column path. Set required: false on the column to allow no matches.",
    },
  ]);
});

it("keeps the field advice for both swapped cells", async () => {
  const mismatch = { kind: "mismatch", remediation: nodeTableRule.meta.remediation };
  expect(await findingsFor("invalid/threshold-swap")).toMatchObject([
    { ...mismatch, locator: { nodeId: "error-rate" } },
    { ...mismatch, locator: { nodeId: "slow-requests" } },
  ]);
});
