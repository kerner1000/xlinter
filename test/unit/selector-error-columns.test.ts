import { describe, expect, it } from "vitest";
import { parseSelector } from "../../src/selector/jsonpath.js";
import { selectorString } from "../../src/selector/schema.js";

describe("selector columns in the original input", () => {
  it.each([
    ["  $.items['name]", "single", 11],
    ['\t$["name]', "double", 4],
    ['  $[?@.name == "draft]', "double", 16],
    ["$[?@.a == 'ok' && @.b != 'x]", "single", 26],
  ])("reports an unclosed quote in %j", (selector, style, column) => {
    expect(() => parseSelector(selector)).toThrow(
      expect.objectContaining({
        name: "SelectorError",
        selector,
        column,
        message: expect.stringContaining(
          `unclosed ${style} quote (in selector ${JSON.stringify(selector)}, col ${column})`,
        ),
      }),
    );
  });

  it("reports the opening quote during config validation", () => {
    const selector = '  $[?@.name == "draft]';
    expect(selectorString.safeParse(selector).error?.issues[0]?.message).toBe(
      `unclosed double quote (in selector ${JSON.stringify(selector)}, col 16)`,
    );
  });

  it("still points to the bracket after a closed string", () => {
    expect(() => parseSelector("$['name'")).toThrow("unclosed '[' (in selector \"$['name'\", col 2)");
  });

  it("keeps a closing bracket inside a quoted name or filter literal", () => {
    expect(parseSelector("$['a]b'][?@.name == \"x]y\"]")).toEqual([
      { kind: "key", key: "a]b" },
      { kind: "filter", conjuncts: [{ members: ["name"], op: "==", literal: "x]y" }] },
    ]);
  });

  it.each([
    ["  $..a", 4],
    ["\t$.a[", 5],
    ["  $['a\\b']", 7],
    ["\t $[?@.a || @.b]", 4],
    ["  name", 3],
    ["   ", 1],
  ])("reports the column for %j", (selector, column) => {
    expect(() => parseSelector(selector)).toThrow(
      expect.objectContaining({
        name: "SelectorError",
        selector,
        column,
        message: expect.stringContaining(`(in selector ${JSON.stringify(selector)}, col ${column})`),
      }),
    );
  });

  it("reports the same column during config validation", () => {
    expect(selectorString.safeParse("  $..a").error?.issues[0]?.message).toContain(
      'in selector "  $..a", col 4',
    );
  });

  it("still accepts whitespace around a valid selector", () => {
    expect(parseSelector(" \t$.name  ")).toEqual([{ kind: "key", key: "name" }]);
  });
});
