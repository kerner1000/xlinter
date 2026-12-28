import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { runFixtureCase, runRuleOnDir } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/", import.meta.url);
const remediation = "Remove the matching node or correct the selector so it matches no nodes.";

describe("absent assertion remediation", () => {
  it("explains how to remove a forbidden field in an embedded document", async () => {
    const dir = fileURLToPath(new URL("nodes/fixtures/invalid/decode-inner-forbidden-present", fixtures));
    const { result } = await runFixtureCase(nodesRule, dir);
    expect(result.findings).toMatchObject([{
      kind: "forbidden",
      message: "forbidden value $.hostNetwork is present",
      expected: "absent",
      found: "true",
      locator: {
        file: "traefik.yaml", docPath: "$.hostNetwork", embeddedIn: "$.spec.valuesContent",
        line: 4, column: 18,
      },
      remediation,
    }]);
  });

  it("reports false and null on the matching row only, skipping rows without either field", async () => {
    const dir = fileURLToPath(new URL("node-table/fixtures/invalid/optional-cell", fixtures));
    const options = nodeTableRule.meta.optionsSchema.parse({
      parse: "yaml",
      select: "$.rows[*]",
      key: "$.id",
      common: [
        { path: "$.settings.timeout", absent: true },
        { path: "$.limits[0]", absent: true },
      ],
    });
    const result = await runRuleOnDir(nodeTableRule, dir, options);
    expect(result.findings).toMatchObject([
      {
        kind: "forbidden", expected: "absent", found: "false", remediation,
        locator: { nodeId: "wrong", docPath: "$.rows[2].settings.timeout", line: 6 },
      },
      {
        kind: "forbidden", expected: "absent", found: "null", remediation,
        locator: { nodeId: "wrong", docPath: "$.rows[2].limits[0]", line: 7 },
      },
    ]);
  });

  it("keeps the rule's value advice for an ordinary mismatch", async () => {
    const dir = fileURLToPath(new URL("nodes/fixtures/invalid/wrong-value", fixtures));
    const { result } = await runFixtureCase(nodesRule, dir);
    expect(result.findings).toMatchObject([{ kind: "mismatch", remediation: nodesRule.meta.remediation }]);
  });
});
