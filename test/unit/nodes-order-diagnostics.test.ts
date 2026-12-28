import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { lintProject, runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { compareDocOrder } from "../../src/structured/doc.js";
import { parseStructured } from "../../src/structured/parse.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/nodes/fixtures/invalid/", import.meta.url);

describe("nodes order diagnostics", () => {
  it("distinguishes alias carriers even when both operands have the same inner path", async () => {
    const root = { absPath: "/virtual", kind: "repo" };
    const target = { root, relPath: "data.yaml", absPath: "/virtual/data.yaml", nodeType: "file" as const };
    const services = realServices();
    const content = "base: &block |\n  port: 80\n  name: web\nitems: [*block, *block]\n";
    const options = nodesRule.meta.optionsSchema.parse({
      parse: "yaml",
      decode: { path: "$.items[*]", as: "yaml" },
      select: "$",
      assert: [{ path: "$.port", required: true }],
      order: [{ before: "$.port", after: "$.name" }, { before: "$.port", after: "$.port" }],
    });
    const { findings } = await runInstanceForTesting(
      nodesRule,
      {
        id: "local/order", type: "nodes", enabled: true, onEmpty: "na", params: {},
        definedIn: "/virtual/.xlinter.yaml",
      },
      options, root, [target],
      { ...services, fs: { ...services.fs, readText: async () => content } },
    );

    const advice = "Reorder the carriers at $.items[1] and $.items[0], or change the order constraint.";
    expect(findings).toMatchObject([
      {
        kind: "mismatch",
        message: "order violation: $.port must precede $.name",
        expected: "$.port before $.name",
        locator: { line: 3, docPath: "$.name", embeddedIn: "$.items[0]" },
        found: "$.port in $.items[1] at or after $.name in $.items[0]",
        remediation: advice,
      },
      { remediation: "Change the order constraint: $.port in $.items[0] cannot precede itself." },
      {
        found: "$.port in $.items[1] at or after $.port in $.items[0]",
        remediation: advice,
      },
      { remediation: "Change the order constraint: $.port in $.items[1] cannot precede itself." },
    ]);
  });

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

  it("tailors remediation when a constraint compares a node to itself or its ancestor", async () => {
    const seq = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-sequence-items", fixtures)),
    );
    const selfFinding = seq.result.findings.find(
      (f) => f.found === "$.steps[1] (line 3) at or after $.steps[1] (line 3)",
    );
    expect(selfFinding?.remediation).toBe(
      "Change the order constraint: $.steps[1] (line 3) cannot precede itself.",
    );

    const map = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-mapping-keys", fixtures)),
    );
    const descendantFinding = map.result.findings.find(
      (f) => f.found === "$.nested.a (line 7) at or after $.nested (line 6)",
    );
    expect(descendantFinding?.remediation).toBe(
      "Change the order constraint: $.nested.a (line 7) is inside $.nested (line 6) and cannot precede it.",
    );
  });

  it("matches Document.toJS() and enforces maxAliasCount: 100 on alias bombs", () => {
    const samples = [
      "a: 1\nb: [true, null, 'text']\nc:\n  nested: 2.5\n",
      "%YAML 1.1\n---\nbase: &b\n  x: 1\n  y: 2\nmerged:\n  <<: *b\n  y: 3\n",
      "steps: !!pairs\n  - build: 1\n  - pack: 2\n",
    ];
    for (const src of samples) {
      const parsed = parseStructured("sample.yaml", src, "yaml");
      expect(parsed.roots[0]?.value).toEqual(parseDocument(src).toJS());
    }

    // 2^7 = 128 alias expansions exceeds yaml's default maxAliasCount of 100.
    const bomb = [
      "a0: &a0 [x, x]",
      "a1: &a1 [*a0, *a0]",
      "a2: &a2 [*a1, *a1]",
      "a3: &a3 [*a2, *a2]",
      "a4: &a4 [*a3, *a3]",
      "a5: &a5 [*a4, *a4]",
      "a6: &a6 [*a5, *a5]",
      "a7: [*a6, *a6]",
      "",
    ].join("\n");
    expect(() => parseDocument(bomb).toJS()).toThrow(/Excessive alias count/);
    expect(() => parseStructured("bomb.yaml", bomb, "yaml")).toThrow(/Excessive alias count/);
  });

  it("orders aliased content in yaml-multi and frontmatter documents", () => {
    const multi = parseStructured(
      "multi.yaml",
      [
        "first: 1",
        "---",
        "defaults: &d",
        "  late: 1",
        "  early: 2",
        "copy: *d",
        "",
      ].join("\n"),
      "yaml-multi",
    );
    const multiLate = multi.select("$.copy.late")[0]!;
    const multiEarly = multi.select("$.copy.early")[0]!;
    const multiDefaultsEarly = multi.select("$.defaults.early")[0]!;
    expect(compareDocOrder(multiLate, multiEarly)).toBeLessThan(0);
    expect(compareDocOrder(multiDefaultsEarly, multiLate)).toBeLessThan(0);

    const fm = parseStructured(
      "doc.md",
      [
        "---",
        "defaults: &d",
        "  late: 1",
        "  early: 2",
        "copy: *d",
        "---",
        "# Body",
        "",
      ].join("\n"),
      "frontmatter",
    );
    const fmLate = fm.select("$.copy.late")[0]!;
    const fmEarly = fm.select("$.copy.early")[0]!;
    const fmDefaultsEarly = fm.select("$.defaults.early")[0]!;
    expect(compareDocOrder(fmLate, fmEarly)).toBeLessThan(0);
    expect(compareDocOrder(fmDefaultsEarly, fmLate)).toBeLessThan(0);
  });

  it("compares sibling indices numerically past 9", () => {
    const mapYaml = Array.from({ length: 12 }, (_, i) => `k${i}: ${i}`).join("\n") + "\n";
    const mapDoc = parseStructured("wide.yaml", mapYaml, "yaml");
    const k2 = mapDoc.select("$.k2")[0]!;
    const k10 = mapDoc.select("$.k10")[0]!;
    expect(k2.order).toEqual([0, 2]);
    expect(k10.order).toEqual([0, 10]);
    expect(compareDocOrder(k2, k10)).toBeLessThan(0);

    const seqYaml = "items:\n" + Array.from({ length: 12 }, (_, i) => `  - ${i}`).join("\n") + "\n";
    const seqDoc = parseStructured("list.yaml", seqYaml, "yaml");
    const i2 = seqDoc.select("$.items[2]")[0]!;
    const i10 = seqDoc.select("$.items[10]")[0]!;
    expect(compareDocOrder(i2, i10)).toBeLessThan(0);
  });

  it("handles mapping keys written as aliases (scalar vs collection anchors)", () => {
    const yaml = [
      "scalarKey: &sk target",
      "seqKey: &ck [a]",
      "\"*ck\": old",
      "middle: 1",
      "*sk : scalarVal",
      "*ck : collectionVal",
      "",
    ].join("\n");
    const doc = parseStructured("alias-keys.yaml", yaml, "yaml");
    const middle = doc.select("$.middle")[0]!;
    const scalarAliased = doc.select("$.target")[0]!;
    const collectionAliased = doc.select("$['*ck']")[0]!;

    expect(scalarAliased.value).toBe("scalarVal");
    expect(scalarAliased.locator.line).toBe(5);
    expect(compareDocOrder(middle, scalarAliased)).toBeLessThan(0);

    expect(collectionAliased.value).toBe("collectionVal");
    expect(collectionAliased.order).toBeUndefined();
    expect(collectionAliased.locator.line).toBeUndefined();
  });

  it("reports both other and mismatch from one order constraint when both occur", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xlinter-order-both-"));
    try {
      writeFileSync(
        join(dir, ".xlinter.yaml"),
        [
          "version: 1",
          "discovery: walk",
          "ignore: [.xlinter.yaml]",
          "rules:",
          "  mixed-order:",
          "    type: nodes",
          "    parse: yaml",
          '    select: "$"',
          "    assert:",
          '      - { path: "$.anchor", required: true }',
          "    order:",
          '      - { before: "$.items[*].x", after: "$.anchor" }',
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "data.yaml"),
        [
          "%YAML 1.1",
          "---",
          "base: &b",
          "  x: 1",
          "anchor: 0",
          "items:",
          "  - <<: *b",
          "  - x: 2",
          "",
        ].join("\n"),
      );

      const run = await lintProject({ cwd: dir });
      const kinds = run.findings.map((f) => f.kind).sort();
      expect(kinds).toEqual(["mismatch", "other"]);
      expect(run.findings.find((f) => f.kind === "other")?.locator.docPath).toBe("$.items[0].x");
      expect(run.findings.find((f) => f.kind === "mismatch")?.found).toBe(
        "$.items[1].x (line 8) at or after $.anchor (line 5)",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("locates and orders !!pairs entries while rejecting unsupported pair keys", async () => {
    const { result } = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-pairs-sequence", fixtures)),
    );
    expect(result.findings).toMatchObject([
      {
        found: "$.steps[1].pack (line 3) at or after $.steps[0].build (line 2)",
        remediation:
          "Move $.steps[1].pack (line 3) above $.steps[0].build (line 2), or change the order constraint.",
      },
    ]);

    const unsupported = parseStructured(
      "pairs.yaml",
      "steps: !!pairs\n  - ? [a]\n    : 1\n",
      "yaml",
    );
    const entry = unsupported.select("$.steps[0]['[ a ]']")[0]!;
    expect(entry.value).toBe(1);
    expect(entry.order).toBeUndefined();
    expect(entry.locator.line).toBeUndefined();
  });
});
