import { describe, expect, it } from "vitest";
import { parseErrorReport } from "../../src/rule/parse-error.js";
import { DeepNestingError, DocParseError, type DocFormat, type ReportInput } from "../../src/rule/types.js";
import { applyDecode } from "../../src/rules/shared/decode.js";
import { parseStructured } from "../../src/structured/parse.js";

/** Build `{"a": [[[...1...]]]}` with `depth` nested flow arrays (valid JSON and YAML). */
function nestedFlowArrays(depth: number): string {
  return `{"a": ${"[".repeat(depth)}1${"]".repeat(depth)}}`;
}

/** Build a multi-line nested block mapping with `depth` levels. */
function nestedBlockMapping(depth: number): string {
  const lines: string[] = [];
  for (let i = 0; i < depth; i += 1) {
    lines.push(`${" ".repeat(i)}a:`);
  }
  lines.push(`${" ".repeat(depth)}1`);
  return `${lines.join("\n")}\n`;
}

function parseError(file: string, content: string, format: DocFormat): DocParseError {
  try {
    parseStructured(file, content, format);
  } catch (e) {
    if (e instanceof DocParseError) return e;
    throw e;
  }
  throw new Error("expected a parse error");
}

// Deep enough to exhaust the call stack even after V8 JIT warmup.
const DEEP = 10_000;
const EXPECTED_MESSAGE = "content is nested too deeply to parse";
const EXPECTED_REMEDIATION = "Reduce the nesting in the file, or exclude it from the rule's targets.";

describe("deeply nested files that exhaust the parser call stack", () => {
  it.each<{ name: string; file: string; content: string; format: DocFormat }>([
    {
      name: "JSON flow arrays",
      file: "deep.json",
      content: nestedFlowArrays(DEEP),
      format: "json",
    },
    {
      name: "YAML flow arrays",
      file: "deep.yaml",
      content: nestedFlowArrays(DEEP),
      format: "yaml",
    },
    {
      name: "YAML multi-line block mapping",
      file: "block.yaml",
      content: nestedBlockMapping(3_000),
      format: "yaml",
    },
    {
      name: "yaml-multi later document",
      file: "multi.yaml",
      content: `a: 1\n---\n${nestedFlowArrays(DEEP)}\n`,
      format: "yaml-multi",
    },
    {
      name: "frontmatter block",
      file: "doc.md",
      content: `---\n${nestedFlowArrays(DEEP)}\n---\n\n# Heading\n`,
      format: "frontmatter",
    },
  ])("reports nesting depth without runtime wording or position: $name", ({ file, content, format }) => {
    const first = parseError(file, content, format);
    const second = parseError(file, content, format);

    expect(first).toBeInstanceOf(DeepNestingError);
    expect(first).toBeInstanceOf(DocParseError);
    expect(first.file).toBe(file);
    expect(first.line).toBeUndefined();
    expect(first.message).toBe(EXPECTED_MESSAGE);
    expect(first.message).not.toMatch(/call stack|stack overflow|recursion|column|line/i);

    const report1 = parseErrorReport(first);
    const report2 = parseErrorReport(second);
    expect(report1).toEqual({
      kind: "parse-error",
      severity: "error",
      message: `cannot parse target: ${EXPECTED_MESSAGE}`,
      locator: { file },
      remediation: EXPECTED_REMEDIATION,
    });
    expect(report1).toEqual(report2);
    expect(report1.remediation).not.toContain("syntax");
  });

  it("reports deep nesting in an embedded decoded YAML string without extending DecodeResult", () => {
    const content = `kind: Chart\nspec:\n  note: x\n  values: ${JSON.stringify(nestedFlowArrays(DEEP))}\n`;
    const doc = parseStructured("outer.yaml", content, "yaml");
    const result = doc.select("$.spec.values")[0]!.decode("yaml");
    expect(result).toEqual({
      ok: false,
      reason: "parse-error",
      message: EXPECTED_MESSAGE,
    });
    expect(Object.keys(result)).toEqual(["ok", "reason", "message"]);

    const findings: ReportInput[] = [];
    const decoded = applyDecode(
      doc,
      { path: "$.spec.values", as: "yaml", required: true },
      "outer.yaml",
      (finding) => findings.push(finding),
      () => undefined,
    );
    expect(decoded).toBeUndefined();
    expect(findings).toEqual([
      {
        kind: "parse-error",
        severity: "error",
        message: `cannot parse embedded yaml at $.spec.values: ${EXPECTED_MESSAGE}`,
        locator: { file: "outer.yaml", line: 4, column: 11, docPath: "$.spec.values" },
        expected: "well-formed yaml",
        found: "unparseable content",
        remediation:
          "Reduce the nesting in the embedded string, or exclude the file from the rule's targets.",
      },
    ]);
  });

  it("keeps the syntax message and remediation for a real syntax error", () => {
    const jsonError = parseError("broken.json", '{"a": [1, 2}\n', "json");
    expect(jsonError).not.toBeInstanceOf(DeepNestingError);
    expect(parseErrorReport(jsonError)).toMatchObject({
      kind: "parse-error",
      severity: "error",
      remediation: "Fix the file's syntax; the rule cannot evaluate malformed content.",
    });

    const yamlError = parseError("broken.yaml", "a: [1, 2\n", "yaml");
    expect(yamlError).not.toBeInstanceOf(DeepNestingError);
    expect(yamlError.message).toContain("line");
    expect(yamlError.message).toContain("column");
    expect(parseErrorReport(yamlError)).toMatchObject({
      kind: "parse-error",
      severity: "error",
      remediation: "Fix the file's syntax; the rule cannot evaluate malformed content.",
    });
  });

  it("parses and evaluates 100 nested levels without a fixed limit", () => {
    const content = nestedFlowArrays(100);
    for (const [file, format] of [
      ["nested100.json", "json"],
      ["nested100.yaml", "yaml"],
    ] as const) {
      const doc = parseStructured(file, content, format);
      const nodes = doc.select("$.a");
      expect(nodes).toHaveLength(1);
      let cur: unknown = nodes[0]!.value;
      for (let i = 0; i < 100; i += 1) {
        expect(Array.isArray(cur)).toBe(true);
        cur = (cur as unknown[])[0];
      }
      expect(cur).toBe(1);
    }
  });
});
