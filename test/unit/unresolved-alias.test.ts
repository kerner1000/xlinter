import { describe, expect, it } from "vitest";
import { parseStructured } from "../../src/structured/parse.js";
import { DocParseError, type DocFormat } from "../../src/rule/types.js";

function parseError(content: string, format: DocFormat): unknown {
  try {
    parseStructured("data.yaml", content, format);
  } catch (e) {
    return e;
  }
  return undefined;
}

const UNRESOLVED = "alias *missing has no anchor before it";

describe("content that yaml rejects only when converting it", () => {
  it.each<{ name: string; content: string; line: number; format?: DocFormat }>([
    { name: "a value", content: "a: 1\nref: *missing\n", line: 2 },
    { name: "a key", content: "a: 1\n*missing : 2\n", line: 2 },
    { name: "an anchor set later", content: "ref: *missing\nbase: &missing 1\n", line: 1 },
    {
      name: "an anchor from another document",
      content: "base: &missing 1\n---\na: 1\nref: *missing\n",
      line: 4,
      format: "yaml-multi",
    },
    {
      name: "frontmatter",
      content: "---\nok: &ok 1\nuse: *ok\nref: *missing\n---\n",
      line: 4,
      format: "frontmatter",
    },
  ])("locates an alias without an anchor: $name", ({ content, line, format = "yaml" }) => {
    const error = parseError(content, format);
    expect(error).toBeInstanceOf(DocParseError);
    expect(error).toMatchObject({ file: "data.yaml", line, message: UNRESOLVED });
  });

  it("names the file when aliases expand too far", () => {
    const list = (item: string): string => `[${Array(10).fill(item).join(", ")}]`;
    const content = `a: &a ${list("1")}\nb: &b ${list("*a")}\nc: ${list("*b")}\n`;
    const error = parseError(content, "yaml");
    expect(error).toBeInstanceOf(DocParseError);
    expect(error).toMatchObject({
      file: "data.yaml", line: undefined, message: expect.stringContaining("Excessive alias count"),
    });
  });

  it("reports an alias in an embedded document as a value, not a throw", () => {
    const doc = parseStructured("data.yaml", "values: |\n  ref: *missing\n", "yaml");
    expect(doc.select("$.values")[0]!.decode("yaml")).toEqual({
      ok: false, reason: "parse-error", message: `${UNRESOLVED} at line 1 of the embedded string`,
    });
  });
});
