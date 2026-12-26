import { describe, expect, it } from "vitest";
import type { DocFormat } from "../../src/rule/types.js";
import { parseStructured } from "../../src/structured/parse.js";

const BASE = "base: &base\n  restart: always\n";

/** The error parsing throws, reduced to what a finding shows. */
function parseError(content: string, format: DocFormat = "yaml"): unknown {
  try {
    parseStructured("data", content, format);
  } catch (e) {
    const { name, message, file, line } = e as Error & { file?: string; line?: number };
    return { name, message, file, line };
  }
  return undefined;
}

describe("merge keys under YAML 1.2", () => {
  it.each<{ format: DocFormat; content: string; line: number }>([
    { format: "yaml", content: `${BASE}web:\n  <<: *base\n`, line: 4 },
    { format: "yaml", content: `%YAML 1.2\n---\n${BASE}web:\n  <<: *base\n`, line: 6 },
    { format: "yaml-multi", content: `first: 1\n---\n${BASE}web:\n  <<: *base\n`, line: 6 },
    { format: "frontmatter", content: `---\n${BASE}web:\n  <<: *base\n---\n# Title\n`, line: 5 },
  ])("applies them for $format and locates the value at the merge", ({ format, content, line }) => {
    const doc = parseStructured("data", content, format);
    expect(doc.select("$.web[*]")).toHaveLength(1);
    expect(doc.select("$.web.restart")).toMatchObject([
      { value: "always", order: undefined, locator: { line, docPath: "$.web.restart" } },
    ]);
  });

  it("applies them in an embedded document", () => {
    const doc = parseStructured(
      "chart.yaml",
      "values: |\n  base: &base\n    restart: always\n  web:\n    <<: *base\n",
      "yaml",
    );
    const decoded = doc.select("$.values")[0]!.decode("yaml");
    expect(decoded).toMatchObject({ ok: true, degraded: false });
    if (!decoded.ok) return;
    expect(decoded.doc.select("$.web.restart")).toMatchObject([
      { value: "always", locator: { line: 5, embeddedIn: "$.values" } },
    ]);
  });

  it("reports a malformed merge in an embedded document as a value, not a throw", () => {
    const doc = parseStructured("chart.yaml", "values: |\n  web:\n    <<: text\n", "yaml");
    expect(doc.select("$.values")[0]!.decode("yaml")).toEqual({
      ok: false,
      reason: "parse-error",
      message:
        "the value of a merge key (<<) must be a mapping or a list of mappings at line 2 of the embedded string",
    });
  });

  it("keeps own keys over merged ones and earlier sources over later ones", () => {
    const doc = parseStructured(
      "data.yaml",
      "a: &a { x: a, y: a, z: a }\nb: &b { x: b, y: b, w: b }\n" +
        "list: { x: own, <<: [*a, *b] }\ntwice:\n  <<: *b\n  <<: *a\n  y: own\n",
      "yaml",
    );
    expect(doc.select("$.list")[0]?.value).toEqual({ x: "own", y: "a", z: "a", w: "b" });
    expect(doc.select("$.twice")[0]?.value).toEqual({ x: "b", y: "own", w: "b", z: "a" });
  });

  it.each([
    { base: "80", own: '"80"', name: "80" },
    { base: '"80"', own: "80", name: "80" },
    { base: "true", own: '"true"', name: "true" },
    { base: '"false"', own: "false", name: "false" },
  ])("keeps mixed scalar overrides from $base to $own through another merge", ({ base, own, name }) => {
    const doc = parseStructured("data.yaml", `base: &base { ${base}: old }
mid: &mid
  <<: *base
  ${own}: new
top:
  <<: *mid
inline:
  <<:
    ${own}: new
    <<: *base
first: { <<: [*base, { ${own}: later }] }
`, "yaml");
    expect(doc.select(`$.mid['${name}']`)[0]?.value).toBe("new");
    expect(doc.select(`$.top['${name}']`)[0]).toMatchObject({ value: "new", locator: { line: 6 } });
    expect(doc.select(`$.inline['${name}']`)[0]).toMatchObject({ value: "new", locator: { line: 9 } });
    expect(doc.select(`$.first['${name}']`)[0]?.value).toBe("old");
  });

  it("preserves scalar key anchors used as values during a merge", () => {
    const doc = parseStructured("data.yaml", `base: &base
  &port 80: old
mid: &mid { <<: *base, "80": new }
top: { <<: *mid }
port: *port
`, "yaml");
    expect(doc.select("$.port")[0]?.value).toBe(80);
    expect(doc.select("$.top['80']")[0]?.value).toBe("new");
  });

  it("uses an alias key to override a merged string key", () => {
    const doc = parseStructured("data.yaml", `port: &port 80
out:
  <<:
    <<: { "80": old }
    *port : new
`, "yaml");
    expect(doc.select("$.out['80']")[0]).toMatchObject({ value: "new", locator: { line: 5 } });
  });

  it("leaves other scalars to the YAML 1.2 core schema", () => {
    const doc = parseStructured(
      "data.yaml",
      "base: &base { flag: yes, day: 2001-01-01 }\nweb: { <<: *base }\n",
      "yaml",
    );
    expect(doc.select("$.web")[0]?.value).toEqual({ flag: "yes", day: "2001-01-01" });
  });

  it("treats << as ordinary text when quoted, used as a value, or written in JSON", () => {
    const doc = parseStructured(
      "data.yaml",
      `${BASE}web: { "<<": *base }\nscalar: { '<<': text }\nvalue: <<\n`,
      "yaml",
    );
    expect(doc.select("$.web['<<'].restart")[0]?.value).toBe("always");
    expect(doc.select("$.scalar['<<']")[0]?.value).toBe("text");
    expect(doc.select("$.value")[0]?.value).toBe("<<");

    const json = parseStructured("data.json", '{ "web": { "<<": { "a": 1 } } }', "json");
    expect(json.select("$.web")[0]?.value).toEqual({ "<<": { a: 1 } });
  });

  it("does not check pairs that yaml converts without merging", () => {
    expect(parseError("list: !!omap [<<: text]\n")).toBeUndefined();
    expect(parseError("list: !!pairs [<<: text]\n")).toMatchObject({ name: "DocParseError" });
  });
});

describe("malformed merge keys", () => {
  const NOT_A_MAPPING = "the value of a merge key (<<) must be a mapping or a list of mappings";
  const CONTAINS_ITSELF = "a merge key (<<) merges a mapping that contains it";

  it.each<{ name: string; content: string; message: string; line: number; format?: DocFormat }>([
    { name: "a scalar", content: "web:\n  <<: text\n", message: NOT_A_MAPPING, line: 2 },
    { name: "no value", content: "web:\n  <<:\n", message: NOT_A_MAPPING, line: 2 },
    {
      name: "an alias to a scalar",
      content: "base: &base 1\nweb:\n  <<: *base\n",
      message: NOT_A_MAPPING,
      line: 3,
    },
    {
      name: "one bad item in a list",
      content: `${BASE}web:\n  <<:\n    - *base\n    - 3\n`,
      message: NOT_A_MAPPING,
      line: 6,
    },
    {
      name: "a list inside a list",
      content: `${BASE}web:\n  <<: [[*base]]\n`,
      message: NOT_A_MAPPING,
      line: 4,
    },
    {
      name: "an alias without an anchor",
      content: "web:\n  <<: *missing\n",
      message: "merge key (<<) uses alias *missing, which has no anchor before it",
      line: 2,
    },
    {
      name: "the mapping itself",
      content: "web: &web\n  a: 1\n  <<: *web\n",
      message: CONTAINS_ITSELF,
      line: 3,
    },
    {
      name: "an enclosing mapping",
      content: "web: &web\n  list:\n    - <<: [*web]\n",
      message: CONTAINS_ITSELF,
      line: 3,
    },
    {
      name: "a scalar under YAML 1.1",
      content: "%YAML 1.1\n---\nweb:\n  <<: text\n",
      message: NOT_A_MAPPING,
      line: 4,
    },
    {
      name: "a scalar in frontmatter",
      content: "---\nweb:\n  <<: text\n---\n",
      message: NOT_A_MAPPING,
      line: 3,
      format: "frontmatter",
    },
    {
      name: "a scalar in a later document",
      content: "a: 1\n---\nweb:\n  <<: text\n",
      message: NOT_A_MAPPING,
      line: 4,
      format: "yaml-multi",
    },
  ])("rejects $name with a line", ({ content, message, line, format }) => {
    expect(parseError(content, format)).toEqual({
      name: "DocParseError",
      message,
      file: "data",
      line,
    });
  });

  it("rejects merges that double at every level, and accepts a normal chain", () => {
    const chain = (levels: number): string => {
      let yaml = "l0: &l0 { k: 1 }\n";
      for (let i = 1; i <= levels; i++) yaml += `l${i}: &l${i} { <<: [*l${i - 1}, *l${i - 1}] }\n`;
      return yaml;
    };
    expect(parseStructured("data", chain(8), "yaml").select("$.l8.k")[0]?.value).toBe(1);
    // Without the limit, 40 levels would take 2^40 merges.
    expect(parseError(chain(40))).toMatchObject({
      name: "DocParseError",
      message: "merge keys (<<) expand to more than 100000 merges",
      line: 16,
    });
  });
});
