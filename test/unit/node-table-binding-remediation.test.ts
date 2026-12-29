import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/node-table/fixtures/", import.meta.url);

async function findingsFor(name: string) {
  const { result } = await runFixtureCase(nodeTableRule, fileURLToPath(new URL(name, fixtures)));
  return result.findings;
}

const missing = {
  kind: "absence",
  found: "no match",
  remediation: "Add the missing node to this row or correct the column path to select exactly one node.",
};
const ambiguous = {
  kind: "other",
  found: "2 nodes",
  remediation: "Remove extra matches from this row or narrow the column path to select exactly one node.",
};

it("explains how to fix missing and ambiguous threshold bindings", async () => {
  const path = "$.data[?@.refId == 'C'].model.expression";
  const expected = `exactly one node at ${path}`;
  const locator = { file: "alerts.yaml", docPath: "$.groups[0].rules[0]", line: 4, column: 9 };
  expect(await findingsFor("invalid/binding-missing")).toMatchObject([{
    ...missing,
    message: `row "no-threshold": column "threshold" binding missing (${path} matched nothing)`,
    locator: { ...locator, nodeId: "no-threshold" },
    expected,
  }]);
  expect(await findingsFor("invalid/binding-ambiguous")).toMatchObject([{
    ...ambiguous,
    message: 'row "double-c": column "threshold" binding ambiguous (2 nodes)',
    locator: { ...locator, nodeId: "double-c" },
    expected,
  }]);
});

it("gives binding advice for optional cells and an ambiguous optional column", async () => {
  expect(await findingsFor("invalid/optional-cell-binding")).toMatchObject([
    { ...missing, expected: "exactly one node at $.owner" },
    { ...ambiguous, expected: "exactly one node at $.limits[*]" },
  ]);
});

it("distinguishes missing and forbidden cells in optional columns", async () => {
  expect(await findingsFor("invalid/optional-column-missing")).toMatchObject([
    { kind: "absence", found: "missing", remediation: nodeTableRule.meta.remediation },
    {
      kind: "forbidden",
      remediation: "Remove the matching value or correct the column path. Set required: false on the column to allow no matches.",
    },
  ]);
});
