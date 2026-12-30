import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RuleDescriptor } from "../../src/rule/types.js";
import { crossFileRule } from "../../src/rules/cross-file/rule.js";
import { forbiddenTokensRule } from "../../src/rules/forbidden-tokens/rule.js";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { render } from "../../src/rules/shared/asserts.js";
import { parseStructured } from "../../src/structured/parse.js";
import { runRuleOnDir } from "../../src/testing/harness.js";

async function runRule(
  rule: RuleDescriptor<unknown>,
  files: Record<string, string>,
  rawOptions: Record<string, unknown>,
) {
  const dir = mkdtempSync(join(tmpdir(), "xlinter-cyclic-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, "utf8");
    }
    return await runRuleOnDir(rule, dir, rule.meta.optionsSchema.parse(rawOptions));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("render() with cycles, shared DAG aliases, and non-finite numbers", () => {
  it("renders non-finite numbers as literals top-level and nested, keeping -0 as 0", () => {
    expect(render(Number.NaN)).toBe("NaN");
    expect(render(Number.POSITIVE_INFINITY)).toBe("Infinity");
    expect(render(Number.NEGATIVE_INFINITY)).toBe("-Infinity");
    expect(render(-0)).toBe("0");
    expect(render([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1])).toBe(
      "[NaN,Infinity,-Infinity,1]",
    );
    expect(render({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: Number.NEGATIVE_INFINITY })).toBe(
      '{"a":NaN,"b":Infinity,"c":-Infinity}',
    );
  });

  it("renders true ancestor cycles as [Circular] while expanding shared DAG aliases", () => {
    const parseVal = (yaml: string) => parseStructured("a.yaml", yaml, "yaml").roots[0]!.value;
    expect(render(parseVal("&a\nk: 1\nself: *a\n"))).toBe('{"k":1,"self":[Circular]}');
    expect(render(parseVal("&a\nchild:\n  back: *a\n"))).toBe('{"child":{"back":[Circular]}}');
    expect(render(parseVal("&a\n- 1\n- *a\n"))).toBe("[1,[Circular]]");
    expect(render(parseVal("shared: &s { x: 1 }\na: *s\nb: *s\n"))).toBe(
      '{"shared":{"x":1},"a":{"x":1},"b":{"x":1}}',
    );
    expect(render(parseVal("&a\nshared: &s [1, 2]\ncopy: *s\nself: *a\n"))).toBe(
      '{"shared":[1,2],"copy":[1,2],"self":[Circular]}',
    );
  });

  it("keeps JSON.stringify parity for Date, Buffer, undefined, and literal toJSON", () => {
    const date = new Date("2001-12-14T21:59:43Z");
    const buf = Buffer.from([1, 2]);
    expect(render(date)).toBe(JSON.stringify(date));
    expect(render(buf)).toBe(JSON.stringify(buf));
    expect(render(undefined)).toBe("undefined");
    expect(render([undefined, 1])).toBe("[null,1]");
    expect(render({ a: undefined, b: 1, toJSON: "literal" })).toBe('{"b":1,"toJSON":"literal"}');
  });
});

describe("YAML ordered maps and sets", () => {
  it("keeps key types, iteration order and repeated aliases while stopping cycles", () => {
    const yaml = [
      'map: &m !!omap [2: !!set {z, 1, true}, "2": *m, <<: word, true: &tag !!merge <<]',
      "copy: *m",
      "set: &s !!set {acme, ? *tag, ? *s}",
    ].join("\n");
    const pairs = '[[2,["z",1,true]],["2",[Circular]],["<<","word"],[true,"<<"]]';
    const doc = parseStructured("tags.yaml", yaml, "yaml");
    expect(render(doc.roots[0]!.value)).toBe(
      `{"map":${pairs},"copy":${pairs},"set":["acme","<<",[Circular]]}`,
    );
    expect(render([new Map(), new Set()])).toBe("[[],[]]");
  });

  it("preserves nested merge symbols only inside ordered maps and sets", async () => {
    const yaml = "!!omap [nested: [!!merge <<], direct: !!merge <<, set: !!set {? [!!merge <<]}]";
    const doc = parseStructured("tags.yaml", yaml, "yaml");
    expect(render(doc.roots[0]!.value)).toBe('[["nested",["<<"]],["direct","<<"],["set",[["<<"]]]]');
    const result = await runRule(forbiddenTokensRule as RuleDescriptor<unknown>, { "tags.yaml": yaml }, {
      parse: "yaml", select: "$", tokens: ["<<", "null"],
    });
    expect(result.findings.map((f) => f.message)).toEqual(Array(3).fill('forbidden token "<<" found'));
    expect(render([Symbol("<<"), new Set([Symbol("other")])])).toBe("[null,[null]]");
  });

  it("shows actual collection contents in nodes and node-table mismatches", async () => {
    const files = { "tags.yaml": "id: row\nomap: !!omap [a: acme]\nset: !!set {acme}\n" };
    const common = { parse: "yaml", select: "$" };
    const nodes = await runRule(nodesRule as RuleDescriptor<unknown>, files, {
      ...common,
      assert: [{ path: "$.omap", eq: {} }, { path: "$.set", eq: {} }],
    });
    const table = await runRule(nodeTableRule as RuleDescriptor<unknown>, files, {
      ...common,
      key: "$.id",
      rows: { row: { omap: { eq: {} }, set: { eq: {} } } },
    });
    const expected = [
      { kind: "mismatch", expected: "{}", found: '[["a","acme"]]' },
      { kind: "mismatch", expected: "{}", found: '["acme"]' },
    ];
    expect(nodes.findings).toMatchObject(expected);
    expect(table.findings).toMatchObject(expected);
  });

  it.each(["yaml", "yaml-multi", "frontmatter"])("scans keys, values and members in %s", async (parse) => {
    const yaml = "map: !!omap [key: value, <<: !!set {member}]\n";
    const content = parse === "frontmatter" ? `---\n${yaml}---\nmember\n` : yaml;
    const tokens = ["key", "value", "<<", "member"];
    const result = await runRule(forbiddenTokensRule as RuleDescriptor<unknown>, { "tags.yaml": content }, {
      parse, select: "$", tokens: [...tokens, "{}"],
    });
    expect(result.findings).toMatchObject(tokens.map((token) => ({
      kind: "forbidden",
      message: `forbidden token "${token}" found`,
      locator: { docPath: "$" },
    })));
  });

  it("masks a serialized pair and checks boundaries on the decoded values", async () => {
    const files = { "tags.yaml": '!!omap [a: acme, b: !!set {xacme, acmex, "ok\\nacme"}]\n' };
    const rule = forbiddenTokensRule as RuleDescriptor<unknown>;
    const scan = { tokens: ["acme"], boundary: "word", parse: "yaml", select: "$" };
    const unmasked = await runRule(rule, files, scan);
    expect(unmasked.findings).toHaveLength(2);
    const masked = await runRule(rule, files, { ...scan, stripAllowed: ['\\["a","acme"\\]'] });
    expect(masked.findings).toMatchObject([{ kind: "forbidden", found: expect.stringContaining("ok\nacme") }]);
    const raw = await runRule(rule, files, { tokens: ["!!omap", "!!set", "ok\\nacme"] });
    expect(raw.findings).toHaveLength(3);
  });

  it("scans aliases repeatedly and masks only synthetic NULs in cycles", async () => {
    const yaml = 'map: &m !!omap [self: *m, name: "acme\\0"]\ncopy: *m\nset: &s !!set {? *s}\n';
    const result = await runRule(forbiddenTokensRule as RuleDescriptor<unknown>, { "tags.yaml": yaml }, {
      parse: "yaml", select: "$", tokens: ["\0", "Circular"], boundary: "none",
    });
    expect(result.findings).toMatchObject([
      { kind: "forbidden", found: expect.stringContaining("acme\0") },
      { kind: "forbidden", found: expect.stringContaining("acme\0") },
    ]);
  });
});

describe("nodes rule on cyclic YAML targets and non-finite numbers", () => {
  it("reports findings on cyclic targets without crashing and still checks later targets", async () => {
    const result = await runRule(
      nodesRule as RuleDescriptor<unknown>,
      {
        "a-cyclic.yaml": "&a\nk: 1\nself: *a\nseq: &s\n  - 1\n  - *s\n",
        "z-bad.yaml": "k: 1\nself: 2\nseq: [1]\n",
      },
      {
        parse: "yaml",
        select: "$",
        assert: [
          { path: "$.self", eq: 99 },
          { path: "$.self", absent: true },
          { path: "$.seq", containsElement: 99 },
        ],
      },
    );
    expect(result.findings.some((f) => f.kind === "unobservable")).toBe(false);
    const aFindings = result.findings.filter((f) => f.locator.file === "a-cyclic.yaml");
    expect(aFindings).toHaveLength(3);
    expect(aFindings[0]!.found).toContain("[Circular]");
    expect(aFindings[1]!.found).toContain("[Circular]");
    expect(aFindings[2]!.found).toBe("[1,[Circular]]");
    expect(result.findings.filter((f) => f.locator.file === "z-bad.yaml")).toHaveLength(3);
  });

  it("handles cyclic embedded YAML via decode and expands DAG shared aliases normally", async () => {
    const result = await runRule(
      nodesRule as RuleDescriptor<unknown>,
      { "embed.yaml": "values: |\n  &a\n  shared: &s { x: 1 }\n  copy: *s\n  self: *a\n" },
      { parse: "yaml", decode: { path: "$.values", as: "yaml" }, select: "$", assert: [{ path: "$", eq: {} }] },
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.found).toBe('{"shared":{"x":1},"copy":{"x":1},"self":[Circular]}');
  });

  it("renders non-finite YAML numbers as NaN/Infinity/-Infinity in expected and found", async () => {
    const result = await runRule(
      nodesRule as RuleDescriptor<unknown>,
      { "nums.yaml": "a: .nan\nb: .inf\nc: -.inf\n" },
      {
        parse: "yaml",
        select: "$",
        assert: [
          { path: "$.a", eq: Number.POSITIVE_INFINITY },
          { path: "$.b", enum: [Number.NaN, Number.NEGATIVE_INFINITY] },
          { path: "$.c", absent: true },
        ],
      },
    );
    expect(result.findings).toMatchObject([
      { expected: "Infinity", found: "NaN" },
      { expected: "NaN | -Infinity", found: "Infinity" },
      { expected: "absent", found: "-Infinity" },
    ]);
  });
});

describe("node-table rule on cyclic YAML targets and non-finite numbers", () => {
  it("reports cyclic non-scalar row keys and cyclic cells without crashing, and checks later targets", async () => {
    const result = await runRule(
      nodeTableRule as RuleDescriptor<unknown>,
      {
        "a-cyclic.yaml": "rows:\n  - id: &id\n      self: *id\n  - id: ok\n    val: &v\n      back: *v\n",
        "z-bad.yaml": "rows:\n  - id: ok\n    val: wrong\n",
      },
      { parse: "yaml", select: "$.rows[*]", key: "$.id", rows: { ok: { val: { absent: true } } } },
    );
    expect(result.findings.some((f) => f.kind === "unobservable")).toBe(false);
    expect(result.findings).toMatchObject([
      { locator: { file: "a-cyclic.yaml" }, kind: "mismatch", found: '{"self":[Circular]}' },
      { locator: { file: "a-cyclic.yaml", nodeId: "ok" }, kind: "forbidden", found: '{"back":[Circular]}' },
      { locator: { file: "z-bad.yaml", nodeId: "ok" }, kind: "forbidden", found: '"wrong"' },
    ]);
  });

  it("renders non-finite numbers in row cell findings", async () => {
    const result = await runRule(
      nodeTableRule as RuleDescriptor<unknown>,
      { "t.yaml": "rows:\n  - id: r1\n    v: -.inf\n" },
      { parse: "yaml", select: "$.rows[*]", key: "$.id", rows: { r1: { v: { eq: Number.POSITIVE_INFINITY } } } },
    );
    expect(result.findings).toMatchObject([{ expected: "Infinity", found: "-Infinity" }]);
  });
});

describe("cross-file rule on cyclic sequences, DAG aliases, and non-finite numbers", () => {
  it("flattens cyclic sequences without stack overflow (direct, indirect, pure cycle, and key)", async () => {
    const direct = await runRule(
      crossFileRule as RuleDescriptor<unknown>,
      {
        "left.yaml": "items:\n  - id: &k\n      - row1\n      - *k\n    val: &l\n      - a\n      - *l\n",
        "right.yaml": "allowed: &r\n  - a\n  - &b\n    - b\n    - *r\n",
      },
      {
        left: { file: "left.yaml", parse: "yaml", select: "$.items[*]", value: "$.val", key: "$.id" },
        right: { file: "right.yaml", parse: "yaml", value: "$.allowed" },
        relation: "memberOf",
      },
    );
    expect(direct.findings).toEqual([]);

    const pureCycle = await runRule(
      crossFileRule as RuleDescriptor<unknown>,
      { "left.yaml": "v: &a\n  - *a\n", "right.yaml": "v: 1\n" },
      {
        left: { file: "left.yaml", parse: "yaml", value: "$.v" },
        right: { file: "right.yaml", parse: "yaml", value: "$.v" },
        relation: "eq",
      },
    );
    expect(pureCycle.findings).toMatchObject([{ kind: "absence", locator: { file: "left.yaml" } }]);
  });

  it("still expands shared non-cyclic DAG sequence aliases at every reference", async () => {
    const result = await runRule(
      crossFileRule as RuleDescriptor<unknown>,
      { "left.yaml": "v: a\n", "right.yaml": "shared: &s [a]\nvals: [*s, *s]\n" },
      {
        left: { file: "left.yaml", parse: "yaml", value: "$.v" },
        right: { file: "right.yaml", parse: "yaml", value: "$.vals" },
        relation: "eq",
      },
    );
    expect(result.findings).toMatchObject([{ kind: "other", found: "2 scalars" }]);
  });

  it("renders non-finite numbers as NaN/Infinity/-Infinity", async () => {
    const nanEq = await runRule(
      crossFileRule as RuleDescriptor<unknown>,
      { "left.yaml": "v: .inf\n", "right.yaml": "v: .nan\n" },
      {
        left: { file: "left.yaml", parse: "yaml", value: "$.v" },
        right: { file: "right.yaml", parse: "yaml", value: "$.v" },
        relation: "eq",
      },
    );
    expect(nanEq.findings).toMatchObject([
      { kind: "mismatch", expected: "NaN (from right.yaml $.v)", found: "Infinity" },
    ]);

    const member = await runRule(
      crossFileRule as RuleDescriptor<unknown>,
      { "left.yaml": "v: 1\n", "right.yaml": "v: [.nan, .inf, -.inf]\n" },
      {
        left: { file: "left.yaml", parse: "yaml", value: "$.v" },
        right: { file: "right.yaml", parse: "yaml", value: "$.v" },
        relation: "memberOf",
      },
    );
    expect(member.findings).toMatchObject([
      { kind: "mismatch", expected: "[NaN,Infinity,-Infinity] (from right.yaml $.v[0])", found: "1" },
    ]);
  });

  it("checks mixed members while reporting the original declarations in order", async () => {
    const result = await runRule(
      crossFileRule as RuleDescriptor<unknown>,
      {
        "left.yaml": 'v: [2, "2", false, 0, null, .nan]\n',
        "right.yaml": "v: [false, 2, 2, null, -0.0, .nan]\n",
      },
      {
        left: { file: "left.yaml", parse: "yaml", select: "$.v[*]", value: "$" },
        right: { file: "right.yaml", parse: "yaml", value: "$.v" },
        relation: "memberOf",
      },
    );
    expect(result.findings).toMatchObject([{
      kind: "mismatch",
      locator: { file: "left.yaml", docPath: "$.v[1]" },
      expected: "[false,2,2,null,0,NaN] (from right.yaml $.v[0])",
      found: '"2"',
    }]);
  });

  it.each([
    { left: ".nan", right: ".nan", equal: true },
    { left: "-0.0", right: "0.0", equal: true },
    { left: "0.0", right: "-0.0", equal: true },
    { left: '"NaN"', right: ".nan", equal: false },
    { left: ".nan", right: "0", equal: false },
    { left: '"1"', right: "1", equal: false },
  ])("compares $left with $right for eq and memberOf (equal: $equal)", async ({ left, right, equal }) => {
    for (const relation of ["eq", "memberOf"]) {
      const result = await runRule(
        crossFileRule as RuleDescriptor<unknown>,
        { "left.yaml": `v: ${left}\n`, "right.yaml": `v: [${right}]\n` },
        {
          left: { file: "left.yaml", parse: "yaml", value: "$.v" },
          right: { file: "right.yaml", parse: "yaml", value: "$.v" },
          relation,
        },
      );
      expect(result.findings.map((f) => f.kind), relation).toEqual(equal ? [] : ["mismatch"]);
    }
  });
});

describe("forbidden-tokens rule on cyclic YAML targets and DAG aliases", () => {
  it("scans cyclic mappings/sequences without crashing, catches cyclic keys, and checks later targets", async () => {
    const result = await runRule(
      forbiddenTokensRule as RuleDescriptor<unknown>,
      {
        "a-cyclic.yaml": "&a\nsecret_key: *a\nlist: &l\n  - secret_val\n  - *l\n",
        "z-bad.yaml": "msg: secret_val\n",
      },
      { tokens: ["secret_key", "secret_val"], parse: "yaml", select: "$" },
    );
    expect(result.findings.some((f) => f.kind === "unobservable")).toBe(false);
    expect(result.findings).toMatchObject([
      { locator: { file: "a-cyclic.yaml" }, message: 'forbidden token "secret_key" found' },
      { locator: { file: "a-cyclic.yaml" }, message: 'forbidden token "secret_val" found' },
      { locator: { file: "z-bad.yaml" }, message: 'forbidden token "secret_val" found' },
    ]);
  });

  it("does not emit false positives on synthetic cycle markers and expands DAG shared aliases", async () => {
    const clean = await runRule(
      forbiddenTokensRule as RuleDescriptor<unknown>,
      { "a.yaml": "&a\nok: 1\nself: *a\n" },
      { tokens: ["Circular", "[Circular]", "null", "["], boundary: "none", parse: "yaml", select: "$" },
    );
    expect(clean.findings).toEqual([]);

    const dag = await runRule(
      forbiddenTokensRule as RuleDescriptor<unknown>,
      { "dag.yaml": "shared: &s\n  msg: secret\ncopy: *s\n" },
      { tokens: ["secret"], parse: "yaml", select: "$" },
    );
    expect(dag.findings).toHaveLength(2);
  });
});
