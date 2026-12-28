import { describe, expect, it } from "vitest";
import { parseSelector } from "../../src/selector/jsonpath.js";
import { selectorString } from "../../src/selector/schema.js";

describe("selector columns in the original input", () => {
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
