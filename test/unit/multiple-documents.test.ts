import { describe, expect, it } from "vitest";
import { parseErrorReport } from "../../src/rule/parse-error.js";
import { DocParseError, type DocFormat, type ReportInput } from "../../src/rule/types.js";
import { applyDecode } from "../../src/rules/shared/decode.js";
import { parseStructured } from "../../src/structured/parse.js";

/**
 * Content with a second YAML document is well-formed, so the finding has to
 * name the way to read it. The fixture harness matches message text only, so
 * the remediation and the untouched finding fields are asserted here.
 */

function parseError(content: string, format: DocFormat): DocParseError {
  try {
    parseStructured("data.yaml", content, format);
  } catch (e) {
    if (e instanceof DocParseError) return e;
    throw e;
  }
  throw new Error("expected a parse error");
}

const second = (line: number): string =>
  `expected a single YAML document, but a second one starts at line ${line}`;

const TWO = "kind: A\n---\nkind: B\n";

function decodeFindings(content: string): ReportInput[] {
  const findings: ReportInput[] = [];
  const doc = parseStructured("chart.yaml", content, "yaml");
  const decoded = applyDecode(
    doc,
    { path: "$.c", as: "yaml", required: true },
    "chart.yaml",
    (finding) => findings.push(finding),
    () => undefined,
  );
  expect(decoded).toBeUndefined();
  return findings;
}

describe("a second document where one is read", () => {
  it.each<{ name: string; content: string; line: number; format?: DocFormat }>([
    { name: "two documents", content: TWO, line: 2 },
    { name: "a trailing separator", content: "kind: A\n---\n", line: 2 },
    { name: "a second document with only a comment", content: "kind: A\n---\n# off\n", line: 2 },
    { name: "content after a document end marker", content: "kind: A\n...\nkind: B\n", line: 3 },
    { name: "json", content: '{"kind": "A"}\n---\n{"kind": "B"}\n', line: 2, format: "json" },
    {
      name: "frontmatter, at the line in the file",
      content: "---\nkind: A\n--- {kind: B}\n---\n",
      line: 3,
      format: "frontmatter",
    },
  ])("says so in its own words: $name", ({ content, line, format = "yaml" }) => {
    const error = parseError(content, format);
    expect(error).toMatchObject({ file: "data.yaml", line, message: second(line) });
  });

  it("reports the same finding with a remediation that names yaml-multi", () => {
    const report = parseErrorReport(parseError(TWO, "yaml"));
    expect(report).toEqual({
      kind: "parse-error",
      severity: "error",
      message: `cannot parse target: ${second(2)}`,
      locator: { file: "data.yaml", line: 2 },
      remediation: expect.stringContaining("`yaml-multi`"),
    });
    expect(report.remediation).not.toContain("syntax");
    // Rules name the option differently, and not every target is a YAML file.
    expect(report.remediation).not.toContain("parse:");
    expect(report.remediation).toContain("a YAML file");
  });

  it("keeps the syntax error of a malformed first document", () => {
    const error = parseError("kind: [A\n---\nkind: B\n", "yaml");
    expect(error.message).toMatch(/^Flow sequence/);
    expect(parseErrorReport(error).remediation).toBe(
      "Fix the file's syntax; the rule cannot evaluate malformed content.",
    );
  });

  it("reads every document as yaml-multi", () => {
    const doc = parseStructured("data.yaml", TWO, "yaml-multi");
    expect(doc.select("$.kind").map((node) => node.value)).toEqual(["A", "B"]);
  });
});

describe("a second document in an embedded string", () => {
  // The finding sits on the carrier, so the message has to say that its line
  // counts inside the string. Each carrier is on line 4 of the file and the
  // separator on line 2 of the string, which is line 6 of the file for the
  // literal block.
  it.each<{ name: string; content: string }>([
    { name: "a literal block", content: "a: 1\nb: 2\nd: 3\nc: |\n  kind: A\n  ---\n  kind: B\n" },
    { name: "a folded block", content: "a: 1\nb: 2\nd: 3\nc: >\n  kind: A\n\n  ---\n\n  kind: B\n" },
    { name: "a quoted string", content: 'a: 1\nb: 2\nd: 3\nc: "kind: A\\n---\\nkind: B\\n"\n' },
  ])("is a parse-error that counts lines in the string: $name", ({ content }) => {
    const [finding, ...rest] = decodeFindings(content);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      kind: "parse-error",
      severity: "error",
      message: `cannot parse embedded yaml at $.c: ${second(2)} of the embedded string`,
      locator: { file: "chart.yaml", line: 4, docPath: "$.c" },
      remediation: expect.stringContaining("embedded string"),
    });
    expect(finding?.remediation).not.toContain("yaml-multi");
    expect(finding?.remediation).not.toContain("syntax");
  });

  it("keeps the syntax remediation for malformed embedded content", () => {
    const [finding] = decodeFindings("c: |\n  kind: [A\n");
    expect(finding?.remediation).toBe(
      "Fix the embedded YAML syntax; the rule cannot evaluate malformed content.",
    );
  });

  it("adds no field to the decode result", () => {
    const doc = parseStructured("chart.yaml", "c: |\n  kind: A\n  ---\n  kind: B\n", "yaml");
    const result = doc.select("$.c")[0]!.decode("yaml");
    expect(result).toEqual({
      ok: false,
      reason: "parse-error",
      message: `${second(2)} of the embedded string`,
    });
    expect(Object.keys(result)).toEqual(["ok", "reason", "message"]);
  });
});
