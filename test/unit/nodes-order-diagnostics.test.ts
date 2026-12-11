import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/nodes/fixtures/invalid/", import.meta.url);

describe("nodes order diagnostics", () => {
  it("points to the winning scalar key when reporting either operand", async () => {
    const { result } = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-scalar-key-collision", fixtures)),
    );

    expect(result.findings).toMatchObject([
      {
        found: "$['1'] (line 3) at or after $.middle (line 2)",
        remediation: expect.stringContaining("Move $['1'] (line 3) above $.middle (line 2)"),
      },
      {
        found: "$.tail (line 4) at or after $['1'] (line 3)",
        remediation: expect.stringContaining("Move $.tail (line 4) above $['1'] (line 3)"),
      },
    ]);
  });

  it("points to the decoded content in the winning carrier", async () => {
    const { result } = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-decoded-key-collision", fixtures)),
    );

    expect(result.findings).toMatchObject([
      {
        found: "$.alpha (line 6) at or after $.zeta (line 5)",
        remediation: expect.stringContaining("Move $.alpha (line 6) above $.zeta (line 5)"),
      },
    ]);
  });
});
