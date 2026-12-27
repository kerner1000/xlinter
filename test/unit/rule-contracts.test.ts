import { describe, expect, it } from "vitest";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { RuleDescriptor, Target, TargetRoot } from "../../src/rule/types.js";
import { crossFileRule } from "../../src/rules/cross-file/rule.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { textRule } from "../../src/rules/text/rule.js";
import { parseStructured } from "../../src/structured/parse.js";

async function runRule<T>(
  rule: RuleDescriptor<T>,
  files: Record<string, string>,
  options: Record<string, unknown>,
) {
  const root: TargetRoot = { absPath: "/virtual", kind: "repo" };
  const targets: Target[] = Object.keys(files).map((relPath) => ({
    absPath: `/virtual/${relPath}`,
    relPath,
    root,
    nodeType: "file",
  }));
  const entry: ResolvedRuleEntry = {
    id: `test/${rule.type}`,
    type: rule.type,
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: "/virtual/.xlinter.yaml",
    include: Object.keys(files),
  };
  const base = realServices();
  const services = {
    ...base,
    fs: {
      ...base.fs,
      readText: async (absPath: string) => {
        const content = files[absPath.replace(/^\/virtual\//, "")];
        if (content === undefined) throw new Error(`unexpected read: ${absPath}`);
        return content;
      },
    },
  };
  const parsed = rule.meta.optionsSchema.parse(options);
  return (await runInstanceForTesting(rule, entry, parsed, root, targets, services)).findings;
}

describe("cross-file rule contracts", () => {
  it("reports an absence finding when left.select matches nothing", async () => {
    const findings = await runRule(
      crossFileRule,
      { "declared.yaml": "port: 8080\n", "service.yaml": "services: []\n" },
      {
        left: { file: "service.yaml", parse: "yaml", select: "$.services[*]", value: "$.port" },
        right: { file: "declared.yaml", parse: "yaml", select: "$", value: "$.port" },
        relation: "eq",
      },
    );

    expect(findings).toMatchObject([
      {
        kind: "absence",
        message: "left selector matched nothing ($.services[*] in service.yaml)",
        locator: { file: "service.yaml" },
        expected: "at least one node at $.services[*]",
        found: "no match",
      },
    ]);
  });

  it("reports an ambiguous left value even when the first scalar matches right", async () => {
    const findings = await runRule(
      crossFileRule,
      { "declared.yaml": "port: 8080\n", "service.yaml": "ports: [8080, 9090]\n" },
      {
        left: { file: "service.yaml", parse: "yaml", select: "$", value: "$.ports" },
        right: { file: "declared.yaml", parse: "yaml", select: "$", value: "$.port" },
        relation: "eq",
      },
    );

    expect(findings).toMatchObject([
      {
        kind: "other",
        message: "ambiguous value: $.ports matched 2 scalars",
        locator: { file: "service.yaml", docPath: "$" },
        expected: "exactly one scalar at $.ports",
        found: "2 scalars",
      },
    ]);
  });

  it("omits locator.nodeId when left.key resolves to null, multiple scalars, or nothing", async () => {
    const servicesYaml = [
      "items:",
      "  - { id: svc-ok, env: dev }",
      "  - { id: null, env: dev }",
      "  - { id: [svc-a, svc-b], env: dev }",
      "  - { env: dev }",
      "",
    ].join("\n");
    const findings = await runRule(
      crossFileRule,
      { "declared.yaml": "env: prod\n", "services.yaml": servicesYaml },
      {
        left: { file: "services.yaml", parse: "yaml", select: "$.items[*]", key: "$.id", value: "$.env" },
        right: { file: "declared.yaml", parse: "yaml", select: "$", value: "$.env" },
        relation: "eq",
      },
    );

    expect(findings).toHaveLength(4);
    expect(findings[0]?.locator.nodeId).toBe("svc-ok");
    for (const f of findings.slice(1)) {
      expect(f.locator.nodeId).toBeUndefined();
      expect("nodeId" in f.locator).toBe(false);
    }
  });
});

describe("nodes and shared assertion contracts", () => {
  it.each<[string, string, unknown, string]>([
    ["string", 'items: "alpha"\n', "alpha", 'not an array ("alpha")'],
    ["object", "items: { a: 1 }\n", { a: 1 }, 'not an array ({"a":1})'],
    ["null", "items: null\n", null, "not an array (null)"],
  ])(
    "containsElement reports non-array %s values as absence with not-an-array found text",
    async (_label, yaml, element, expectedFound) => {
      const findings = await runRule(
        nodesRule,
        { "config.yaml": yaml },
        { parse: "yaml", select: "$", assert: [{ path: "$.items", containsElement: element }] },
      );

      expect(findings).toMatchObject([
        { kind: "absence", found: expectedFound, locator: { file: "config.yaml", docPath: "$.items" } },
      ]);
    },
  );

  it("containsElement reports the rendered array when an array lacks the element", async () => {
    const findings = await runRule(
      nodesRule,
      { "config.yaml": 'items: ["alpha"]\n' },
      { parse: "yaml", select: "$", assert: [{ path: "$.items", containsElement: "beta" }] },
    );

    expect(findings).toMatchObject([
      { kind: "absence", found: '["alpha"]', locator: { file: "config.yaml", docPath: "$.items" } },
    ]);
  });

  it("scan.split drops empty pieces from leading, trailing, consecutive, and blank delimiters", async () => {
    const clean = await runRule(
      nodesRule,
      { "config.yaml": 'tags: ",alpha,, beta , "\n' },
      {
        parse: "yaml",
        select: "$",
        assert: [
          {
            path: "$.tags",
            scan: { extract: ".+", split: ",", setEq: ["alpha", "beta"], each: { regex: "^[a-z]+$" } },
          },
        ],
      },
    );
    expect(clean).toEqual([]);

    const onlyDelims = await runRule(
      nodesRule,
      { "config.yaml": 'tags: ", ,"\n' },
      {
        parse: "yaml",
        select: "$",
        assert: [{ path: "$.tags", scan: { extract: ".+", split: ",", minCount: 1 } }],
      },
    );
    expect(onlyDelims).toMatchObject([{ kind: "absence", found: "0", expected: ">= 1 match(es)" }]);
  });

  it.each<[string, string, string, string]>([
    ["order.before", "$.missing", "$.present", "$.missing"],
    ["order.after", "$.present", "$.missing", "$.missing"],
  ])("order reports absence when %s matches nothing", async (_label, before, after, missingSelector) => {
    const findings = await runRule(
      nodesRule,
      { "config.yaml": "present: 1\n" },
      {
        parse: "yaml",
        select: "$",
        assert: [{ path: "$.present", eq: 1 }],
        order: [{ before, after }],
      },
    );

    expect(findings).toMatchObject([
      {
        kind: "absence",
        message: `order constraint: ${missingSelector} matched no node`,
        locator: { file: "config.yaml" },
        expected: "both order selectors match at least one node",
        found: `${missingSelector}: no match`,
      },
    ]);
  });
});

describe("text rule options contract", () => {
  const schema = textRule.meta.optionsSchema;

  it.each([
    ["empty object", {}],
    ["all empty arrays", { require: [], forbid: [], requireMatch: [], forbidMatch: [] }],
  ])("rejects %s", (_label, input) => {
    const parsed = schema.safeParse(input);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.message)).toEqual([
      "at least one of require/forbid/requireMatch/forbidMatch must be non-empty",
    ]);
  });

  it.each([
    ["require", { require: ["ok"] }],
    ["forbid", { forbid: ["bad"] }],
    ["requireMatch", { requireMatch: ["^ok$"] }],
    ["forbidMatch", { forbidMatch: ["^bad$"] }],
  ])("accepts %s alone", (_label, input) => {
    expect(schema.safeParse(input).success).toBe(true);
  });
});

describe("structured filter literalEquals strict type contract", () => {
  const doc = parseStructured(
    "items.yaml",
    [
      "items:",
      "  - { id: num-80, port: 80, flag: 1 }",
      '  - { id: str-80, port: "80", flag: "1" }',
      "  - { id: bool-true, port: true, flag: true }",
      "  - { id: num-0, port: 0, flag: 0 }",
      "  - { id: bool-false, port: false, flag: false }",
      '  - { id: empty-str, port: "", flag: "" }',
      "  - { id: null-val, port: null, flag: null }",
      "",
    ].join("\n"),
    "yaml",
  );

  const ids = (selector: string) =>
    doc.select(selector).map((n) => (n.value as { id: string }).id);

  it("compares numbers and strings strictly without JS type coercion", () => {
    expect(ids("$.items[?@.port == 80]")).toEqual(["num-80"]);
    expect(ids("$.items[?@.port == '80']")).toEqual(["str-80"]);
    expect(ids("$.items[?@.flag == 1]")).toEqual(["num-80"]);
    expect(ids("$.items[?@.flag == 0]")).toEqual(["num-0"]);
  });

  it("treats mismatched types as unequal under !=", () => {
    expect(ids("$.items[?@.port != 80]")).toEqual([
      "str-80", "bool-true", "num-0", "bool-false", "empty-str", "null-val",
    ]);
    expect(ids("$.items[?@.flag != 1]")).toEqual([
      "str-80", "bool-true", "num-0", "bool-false", "empty-str", "null-val",
    ]);
    expect(ids("$.items[?@.port != '80']")).toEqual([
      "num-80", "bool-true", "num-0", "bool-false", "empty-str", "null-val",
    ]);
  });
});
