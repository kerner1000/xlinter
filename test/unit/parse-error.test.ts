import { describe, expect, it } from "vitest";
import { describeReadError, parseErrorReport } from "../../src/rule/parse-error.js";
import { DocParseError, type DocFormat, type ReportInput } from "../../src/rule/types.js";
import { applyDecode } from "../../src/rules/shared/decode.js";
import { parseStructured } from "../../src/structured/parse.js";

it.each([undefined, -123456789])("keeps the original message when errno %s has no description", (errno) => {
  const error = Object.assign(new Error("read failed"), { code: "EIO", errno });
  expect(describeReadError(error)).toBe("read failed");
});

function parseError(file: string, content: string, format: DocFormat): DocParseError {
  try {
    parseStructured(file, content, format);
  } catch (e) {
    if (e instanceof DocParseError) return e;
    throw e;
  }
  throw new Error("expected a parse error");
}

function decodeFindings(content: string): ReportInput[] {
  const findings: ReportInput[] = [];
  const doc = parseStructured("outer.yaml", content, "yaml");
  const decoded = applyDecode(
    doc,
    { path: "$.spec.values", as: "yaml", required: true },
    "outer.yaml",
    (finding) => findings.push(finding),
    () => undefined,
  );
  expect(decoded).toBeUndefined();
  return findings;
}

describe("YAML parse-error messages", () => {
  it.each<{ name: string; file: string; content: string; format: DocFormat; line: number; message: string }>([
    {
      name: "plain YAML file",
      file: "plain.yaml",
      content: "name: app\nname: service\n",
      format: "yaml",
      line: 2,
      message: "Map keys must be unique at line 2, column 1",
    },
    {
      name: "unclosed flow sequence in a plain YAML file",
      file: "plain.yaml",
      content: "kind: [bad\n",
      format: "yaml",
      line: 2,
      message: "Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1",
    },
    {
      name: "later document in yaml-multi",
      file: "multi.yaml",
      content: "kind: A\n---\nname: app\nname: service\n",
      format: "yaml-multi",
      line: 4,
      message: "Map keys must be unique at line 4, column 1",
    },
    {
      name: "frontmatter block (file line includes opening delimiter)",
      file: "doc.md",
      content: "---\ntitle: x\nname: app\nname: service\n---\n\n# Doc\n",
      format: "frontmatter",
      line: 4,
      message: "Map keys must be unique at line 4, column 1",
    },
    {
      name: "CRLF frontmatter with BOM",
      file: "doc.md",
      content: "\uFEFF---\r\ntitle: x\r\nname: app\r\nname: service\r\n---\r\n",
      format: "frontmatter",
      line: 4,
      message: "Map keys must be unique at line 4, column 1",
    },
  ])("cites the file line with no trailing colon: $name", ({ file, content, format, line, message }) => {
    const error = parseError(file, content, format);
    expect(error).toMatchObject({ file, line, message });
    expect(error.message.endsWith(":")).toBe(false);

    const report = parseErrorReport(error);
    expect(report).toMatchObject({
      kind: "parse-error",
      severity: "error",
      message: `cannot parse target: ${message}`,
      locator: { file, line },
    });
  });

  // Each carrier is on line 4 of the file and the duplicate key is on line 2
  // of the embedded string (line 6 of the file for the literal block).
  it.each<{ name: string; content: string }>([
    {
      name: "literal block",
      content: "kind: Chart\nspec:\n  note: x\n  values: |\n    name: app\n    name: service\n",
    },
    {
      name: "folded block",
      content: "kind: Chart\nspec:\n  note: x\n  values: >\n    name: app\n\n    name: service\n",
    },
    {
      name: "double-quoted string",
      content: 'kind: Chart\nspec:\n  note: x\n  values: "name: app\\nname: service\\n"\n',
    },
  ])("marks an embedded parse error as string-relative with no trailing colon: $name", ({ content }) => {
    const doc = parseStructured("outer.yaml", content, "yaml");
    const result = doc.select("$.spec.values")[0]!.decode("yaml");
    expect(result).toEqual({
      ok: false,
      reason: "parse-error",
      message: "Map keys must be unique at line 2, column 1 of the embedded string",
    });
    expect(Object.keys(result)).toEqual(["ok", "reason", "message"]);

    const [finding, ...rest] = decodeFindings(content);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      kind: "parse-error",
      severity: "error",
      message:
        "cannot parse embedded yaml at $.spec.values: Map keys must be unique at line 2, column 1 of the embedded string",
      locator: { file: "outer.yaml", line: 4, docPath: "$.spec.values" },
    });
    expect(finding?.message.endsWith(":")).toBe(false);
  });

  // The parser accepts this content; the alias and merge checks reject it later.
  it.each<{ name: string; inner: string[]; detail: string }>([
    {
      name: "alias without an anchor",
      inner: ["name: app", "ref: *missing"],
      detail: "alias *missing has no anchor before it",
    },
    {
      name: "merge of an alias without an anchor",
      inner: ["name: app", "<<: *missing"],
      detail: "merge key (<<) uses alias *missing, which has no anchor before it",
    },
    {
      name: "merge of a scalar",
      inner: ["name: app", "<<: 5"],
      detail: "the value of a merge key (<<) must be a mapping or a list of mappings",
    },
    {
      name: "merge of an enclosing mapping",
      inner: ["base: &base", "  <<: *base"],
      detail: "a merge key (<<) merges a mapping that contains it",
    },
  ])("names the line of a conversion error only for an embedded string: $name", ({ inner, detail }) => {
    const text = `${inner.join("\n")}\n`;
    expect(parseError("plain.yaml", text, "yaml")).toMatchObject({ line: 2, message: detail });

    const message = `${detail} at line 2 of the embedded string`;
    const carriers = [
      `|\n${inner.map((line) => `    ${line}\n`).join("")}`,
      `${JSON.stringify(text)}\n`,
    ];
    for (const carrier of carriers) {
      const content = `kind: Chart\nspec:\n  note: x\n  values: ${carrier}`;
      const doc = parseStructured("outer.yaml", content, "yaml");
      expect(doc.select("$.spec.values")[0]!.decode("yaml")).toEqual({
        ok: false,
        reason: "parse-error",
        message,
      });
      expect(decodeFindings(content)).toMatchObject([
        {
          kind: "parse-error",
          message: `cannot parse embedded yaml at $.spec.values: ${message}`,
          locator: { file: "outer.yaml", line: 4, docPath: "$.spec.values" },
        },
      ]);
    }
  });

  it("marks a nested embedded parse error as string-relative", () => {
    const doc = parseStructured(
      "outer.yaml",
      "outer: |\n  pad: 0\n  inner: |\n    name: app\n    name: service\n",
      "yaml",
    );
    const outer = doc.select("$.outer")[0]!.decode("yaml");
    expect(outer.ok).toBe(true);
    if (!outer.ok) return;
    expect(outer.doc.select("$.inner")[0]!.decode("yaml")).toEqual({
      ok: false,
      reason: "parse-error",
      message: "Map keys must be unique at line 2, column 1 of the embedded string",
    });
  });
});
