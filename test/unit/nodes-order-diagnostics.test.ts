import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintProject } from "../../src/engine/engine.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { parseStructured } from "../../src/structured/parse.js";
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

  it("omits line when a collection key overwrites a scalar key", async () => {
    const { result } = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-collection-key-collision", fixtures)),
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.locator.line).toBeUndefined();
  });

  it("omits line when a merge-alias complex key overwrites a scalar key", async () => {
    const { result } = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-merge-alias-complex-key", fixtures)),
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.locator.line).toBeUndefined();
  });

  it("locates sibling keys alongside merge-alias complex keys without crashing", async () => {
    const cases = [
      {
        name: "YAML 1.1 merge alias",
        yaml: "%YAML 1.1\n---\nbase: &b\n  x: 1\nalpha: 2\n? <<: *b\n: val\n",
        alphaLine: 5,
      },
      {
        name: "YAML 1.2 explicit !!merge alias",
        yaml: "base: &b\n  x: 1\nalpha: 2\n? !!merge <<: *b\n: val\n",
        alphaLine: 3,
      },
      {
        name: "YAML 1.1 sequence merge alias",
        yaml: "%YAML 1.1\n---\nbase: &b\n  x: 1\nalpha: 2\n? <<: [*b]\n: val\n",
        alphaLine: 5,
      },
      {
        name: "nested map merge alias",
        yaml: "%YAML 1.1\n---\nbase: &b\n  x: 1\nalpha: 2\n? outer:\n    <<: *b\n: val\n",
        alphaLine: 5,
      },
    ];

    for (const c of cases) {
      const doc = parseStructured("data.yaml", c.yaml, "yaml");
      const alpha = doc.select("$.alpha");
      expect(alpha, c.name).toHaveLength(1);
      expect(alpha[0]?.value, c.name).toBe(2);
      expect(alpha[0]?.locator.line, c.name).toBe(c.alphaLine);
      expect(alpha[0]?.order, c.name).toEqual([0, 1]);
    }

    // End-to-end rule with no `order` constraint plus YAML 1.2 collision check.
    const dir = mkdtempSync(join(tmpdir(), "xlinter-merge-complex-key-"));
    try {
      writeFileSync(
        join(dir, ".xlinter.yaml"),
        [
          "version: 1",
          "discovery: walk",
          "ignore: [.xlinter.yaml]",
          "rules:",
          "  check-alpha:",
          "    type: nodes",
          "    parse: yaml",
          '    select: "$"',
          "    assert:",
          '      - { path: "$.alpha", eq: 2 }',
          "  check-collision:",
          "    type: nodes",
          "    parse: yaml",
          '    select: "$"',
          "    assert:",
          `      - { path: "$['{ !!merge <<: *b }']", eq: new }`,
          "    order:",
          `      - { before: "$['{ !!merge <<: *b }']", after: "$.alpha" }`,
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "data.yaml"),
        [
          "base: &b",
          "  x: 1",
          '"{ !!merge <<: *b }": old',
          "alpha: 2",
          "? !!merge <<: *b",
          ": new",
          "",
        ].join("\n"),
      );

      const run = await lintProject({ cwd: dir });
      expect(run.findings.filter((f) => f.ruleId === "local/check-alpha")).toEqual([]);
      const collisionFindings = run.findings.filter((f) => f.ruleId === "local/check-collision");
      expect(collisionFindings).toHaveLength(1);
      expect(collisionFindings[0]?.kind).toBe("other");
      expect(collisionFindings[0]?.locator.line).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
