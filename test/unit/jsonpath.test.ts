import { describe, expect, it } from "vitest";
import { parseSelector, SelectorError } from "../../src/selector/jsonpath.js";

function errFor(input: string): SelectorError {
  try {
    parseSelector(input);
  } catch (e) {
    expect(e).toBeInstanceOf(SelectorError);
    return e as SelectorError;
  }
  throw new Error(`expected SelectorError for ${JSON.stringify(input)}`);
}

describe("parseSelector — valid forms", () => {
  it("parses the bare root '$' to zero segments", () => {
    expect(parseSelector("$")).toEqual([]);
  });

  it("parses a dotted name", () => {
    expect(parseSelector("$.name")).toEqual([{ kind: "key", key: "name" }]);
  });

  it("parses a single-quoted bracket name (spaces allowed)", () => {
    expect(parseSelector("$['quoted name']")).toEqual([
      { kind: "key", key: "quoted name" },
    ]);
  });

  it("parses a double-quoted bracket name", () => {
    expect(parseSelector('$["quoted name"]')).toEqual([
      { kind: "key", key: "quoted name" },
    ]);
  });

  it("parses a non-negative index", () => {
    expect(parseSelector("$[0]")).toEqual([{ kind: "index", index: 0 }]);
  });

  it("parses a negative index", () => {
    expect(parseSelector("$[-1]")).toEqual([{ kind: "index", index: -1 }]);
  });

  it.each([0, 1, -1, 10, -10, 100])("parses the index [%d]", (index) => {
    expect(parseSelector(`$[${index}]`)).toEqual([{ kind: "index", index }]);
  });

  it.each([
    ["0", 0],
    ["-0", -0],
    ["-1", -1],
    ["10", 10],
    ["-10", -10],
    ["0.5", 0.5],
    ["-0.5", -0.5],
    ["-0.0", -0],
    ["1.0", 1],
    ["1.50", 1.5],
    ["10.01", 10.01],
  ])("parses the filter number %s", (source, literal) => {
    expect(parseSelector(`$[?@.a == ${source}]`)).toEqual([
      { kind: "filter", conjuncts: [{ members: ["a"], op: "==", literal }] },
    ]);
  });

  it("parses bracket and dot wildcards identically", () => {
    expect(parseSelector("$[*]")).toEqual([{ kind: "wildcard" }]);
    expect(parseSelector("$.*")).toEqual([{ kind: "wildcard" }]);
  });

  it("parses a chained selector", () => {
    expect(parseSelector("$.groups[0].rules[2].uid")).toEqual([
      { kind: "key", key: "groups" },
      { kind: "index", index: 0 },
      { kind: "key", key: "rules" },
      { kind: "index", index: 2 },
      { kind: "key", key: "uid" },
    ]);
  });

  it("treats a quoted name containing a comma or colon as one name", () => {
    expect(parseSelector("$['a,b']")).toEqual([{ kind: "key", key: "a,b" }]);
    expect(parseSelector("$['a:b']")).toEqual([{ kind: "key", key: "a:b" }]);
    expect(parseSelector("$['']")).toEqual([{ kind: "key", key: "" }]);
    expect(parseSelector("$['a\"b']")).toEqual([{ kind: "key", key: 'a"b' }]);
    expect(parseSelector('$["a\'b"]')).toEqual([{ kind: "key", key: "a'b" }]);
  });

  it("respects quotes when finding the closing bracket", () => {
    expect(parseSelector("$['a]b']")).toEqual([{ kind: "key", key: "a]b" }]);
  });

  it("trims surrounding whitespace", () => {
    expect(parseSelector("  $.name  ")).toEqual([{ kind: "key", key: "name" }]);
  });

  it("accepts dashed keys in dotted and quoted names", () => {
    const expected = [{ kind: "key", key: "foo-bar" }];
    expect(parseSelector("$.foo-bar")).toEqual(expected);
    expect(parseSelector("$['foo-bar']")).toEqual(expected);
  });

  it("parses filter selectors", () => {
    expect(parseSelector("$[?(@.x)]")).toEqual([
      { kind: "filter", conjuncts: [{ members: ["x"] }] },
    ]);
    expect(parseSelector("$[?@.refId == 'C']")).toEqual([
      { kind: "filter", conjuncts: [{ members: ["refId"], op: "==", literal: "C" }] },
    ]);
    expect(parseSelector('$[?@.n != 3]')).toEqual([
      { kind: "filter", conjuncts: [{ members: ["n"], op: "!=", literal: 3 }] },
    ]);
    expect(
      parseSelector("$[?@.op == 'add' && @.value.name == 'POD_UID']"),
    ).toEqual([
      {
        kind: "filter",
        conjuncts: [
          { members: ["op"], op: "==", literal: "add" },
          { members: ["value", "name"], op: "==", literal: "POD_UID" },
        ],
      },
    ]);
    expect(parseSelector("$[?@.t == 'a]b']")).toEqual([
      { kind: "filter", conjuncts: [{ members: ["t"], op: "==", literal: "a]b" }] },
    ]);
    expect(parseSelector("$.steps[?@.run == 'npm test || true']")).toEqual([
      { kind: "key", key: "steps" },
      {
        kind: "filter",
        conjuncts: [{ members: ["run"], op: "==", literal: "npm test || true" }],
      },
    ]);
    expect(parseSelector('$.steps[?@.run == "npm test || true"]')).toEqual([
      { kind: "key", key: "steps" },
      {
        kind: "filter",
        conjuncts: [{ members: ["run"], op: "==", literal: "npm test || true" }],
      },
    ]);
    expect(parseSelector("$[?(@.run == 'npm test || true')]")).toEqual([
      {
        kind: "filter",
        conjuncts: [{ members: ["run"], op: "==", literal: "npm test || true" }],
      },
    ]);
    expect(
      parseSelector('$[?@.a == \'x || y\' && @.b != "p || q"]'),
    ).toEqual([
      {
        kind: "filter",
        conjuncts: [
          { members: ["a"], op: "==", literal: "x || y" },
          { members: ["b"], op: "!=", literal: "p || q" },
        ],
      },
    ]);
  });
});

describe("parseSelector — errors carry column info", () => {
  it("rejects a selector not starting with '$' at column 1", () => {
    const e = errFor("name");
    expect(e.message).toContain("selector must start with '$'");
    expect(e.column).toBe(1);
    expect(e.selector).toBe("name");
  });

  it("reserves recursive descent '..'", () => {
    const e = errFor("$..a");
    expect(e.message).toContain("recursive descent '..' is reserved");
    expect(e.message).not.toContain("node-table milestone");
    expect(e.column).toBe(2);
  });

  it("rejects unsupported filter constructs precisely", () => {
    expect(errFor("$[?@.a == 1 || @.b == 2]").message).toContain("'||' is not supported");
    expect(
      errFor("$[?@.run == 'npm test || true' || @.run == 'ok']").message,
    ).toContain("'||' is not supported");
    expect(errFor("$[?@.a == 'x' 'y']").message).toContain("invalid filter literal");
    expect(errFor("$[?@.a < 3]").message).toContain(
      "filter comparisons support only '==' and '!='",
    );
    expect(errFor("$[?match(@.a, 'x')]").message).toContain(
      "filter functions are not supported",
    );
    expect(errFor("$[?@]").message).toContain("bare '@' is not a valid filter");
    expect(errFor("$[?@.a.b.c == 1]").message).toContain("at most two members");
    expect(errFor("$[?@.a == @.b]").message).toContain(
      "against a number or quoted string literal",
    );
    expect(errFor("$[?@.a == bare]").message).toContain("invalid filter literal");
  });

  it.each(["$[?1.a == 1]", "$[?$.a == 1]", "$[?a.b == 1]", "$[?$.a]"])(
    "rejects filter path not starting with '@': %s",
    (selector) => {
      const e = errFor(selector);
      expect(e.message).toContain(
        "filter comparisons must compare '@.field' against a number or quoted string literal",
      );
      expect(e.column).toBe(2);
    },
  );

  it("reserves slice selectors '[a:b]'", () => {
    const e = errFor("$[1:2]");
    expect(e.message).toContain("slice selectors '[a:b]' are reserved");
    expect(e.column).toBe(2);
  });

  it.each([
    "$[a,b]",
    "$['a','b']",
    '$["a","b"]',
    "$['a', 'b']",
    '$[\'a\',"b"]',
    "$['a:b', 'c']",
    "$[0:2, 3]",
  ])("reserves union selector %s", (selector) => {
    const e = errFor(selector);
    expect(e.message).toContain("union selectors '[a,b]' are reserved");
    expect(e.column).toBe(2);
  });

  it.each([
    ["$['a\\nb']", 5],
    ['$["C:\\dir"]', 6],
    ["$['it\\'s']", 6],
    ["$['a\\'b\\'c']", 5],
    ["$.x['a\\\\b']", 7],
    ["$[?@.a == 'C:\\dir']", 14],
    ['$[?@.a == "\\""]', 12],
    ["$[?@.a == 'ok' && @.b != 'x\\y']", 28],
  ])("rejects the backslash inside quotes in %s", (selector, column) => {
    const e = errFor(selector);
    expect(e.message).toContain("backslashes inside quotes are reserved");
    expect(e.message).toContain(`write ' inside "..." and " inside '...'`);
    expect(e.column).toBe(column);
  });

  it.each([
    ["00", "0"],
    ["-0", "0"],
    ["-00", "0"],
    ["01", "1"],
    ["-01", "-1"],
    ["010", "10"],
    ["012345678901234567890123", "12345678901234567890123"],
  ])("rejects the index [%s] and names the spelling to use", (index, fixed) => {
    const e = errFor(`$.a[${index}]`);
    expect(e.message).toContain(`invalid index [${index}]`);
    expect(e.message).toContain(`write [${fixed}]`);
    expect(e.column).toBe(4);
  });

  it.each([
    ["00", "0"],
    ["-00", "-0"],
    ["01", "1"],
    ["-01", "-1"],
    ["010", "10"],
    ["00.5", "0.5"],
    ["-01.5", "-1.5"],
  ])("rejects the filter number %s and names the spelling to use", (literal, fixed) => {
    const e = errFor(`$[?@.a == ${literal}]`);
    expect(e.message).toContain(`invalid filter number ${literal}`);
    expect(e.message).toContain(`write ${fixed}, or '${literal}' to compare with a string`);
    expect(e.column).toBe(2);
  });

  it.each(["+1", ".5", "1.", "1e3", "0x10"])("still rejects the filter literal %s", (literal) => {
    expect(errFor(`$[?@.a == ${literal}]`).message).toContain("invalid filter literal");
  });

  it("reports an unclosed bracket at the opening column", () => {
    const e = errFor("$[0");
    expect(e.message).toContain("unclosed '['");
    expect(e.column).toBe(2);
  });

  it("reports a garbage character with its column", () => {
    const e = errFor("$x");
    expect(e.message).toContain("unexpected character 'x'");
    expect(e.column).toBe(2);
  });

  it("reports a missing property name after '.'", () => {
    const e = errFor("$.");
    expect(e.message).toContain("expected a property name after '.'");
    expect(e.column).toBe(3);
  });

  it.each([
    ["$[abc]", "[abc]"],
    ["$['a' 'b']", "['a' 'b']"],
    ["$['a,b' 'c']", "['a,b' 'c']"],
  ])("rejects an unrecognized bracket body %s", (selector, inner) => {
    const e = errFor(selector);
    expect(e.message).toContain(`unrecognized bracket selector ${inner}`);
    expect(e.column).toBe(2);
  });
});
