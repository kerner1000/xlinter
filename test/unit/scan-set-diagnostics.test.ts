import { describe, expect, it } from "vitest";
import type { ReportInput } from "../../src/rule/types.js";
import { assertion, runAssertion } from "../../src/rules/shared/asserts.js";
import { parseStructured } from "../../src/structured/parse.js";

function scan(value: string, setEq: string[], extract = ".+", group = 0): ReportInput[] {
  const file = "data.yaml";
  const doc = parseStructured(file, JSON.stringify({ value }), "yaml");
  const check = assertion.parse({ path: "$.value", scan: { extract, group, setEq } });
  const findings: ReportInput[] = [];
  runAssertion((finding) => findings.push(finding), file, doc.roots[0]!, check);
  return findings;
}

describe("scan.setEq diagnostics", () => {
  it("distinguishes one member containing a comma from two members", () => {
    expect(scan("a, b", ["a", "b"])).toMatchObject([
      {
        kind: "mismatch",
        message: 'scan set mismatch on $.value — missing: [a, b]; unexpected: ["a, b"]',
        expected: "{a, b}",
        found: '{"a, b"}',
      },
    ]);
    expect(scan("a, b", ["a, b"])).toEqual([]);
  });

  it("distinguishes an empty capture from an empty set", () => {
    expect(scan("a", [], "()a", 1)).toMatchObject([
      {
        kind: "mismatch",
        message: 'scan set mismatch on $.value — missing: []; unexpected: [""]',
        expected: "{}",
        found: '{""}',
      },
    ]);
    expect(scan("a", [""], "()a", 1)).toEqual([]);
  });

  it("quotes ambiguous expected members and preserves ordinary labels", () => {
    expect(scan("ok", ["a, b", "ok", ""])).toMatchObject([
      {
        message: 'scan set mismatch on $.value — missing: ["", "a, b"]; unexpected: []',
        expected: '{"", "a, b", ok}',
        found: "{ok}",
      },
    ]);
  });

  it.each(['"quoted"', "a\\b", "a\tb", " padded "])("quotes %j as one member", (value) => {
    expect(scan(value, [])).toMatchObject([{ found: "{" + JSON.stringify(value) + "}" }]);
  });

  it.each([
    ["U+200B", "ok\u200b", "ok\\u200b"],
    ["U+007F", "ok\u007f", "ok\\u007f"],
  ])("distinguishes %s from its literal escape in both sets", (_, invisible, literal) => {
    const escaped = '"' + literal + '"';
    const quoted = JSON.stringify(literal);
    expect(scan(literal, [invisible])).toMatchObject([{
      message: `scan set mismatch on $.value — missing: [${escaped}]; unexpected: [${quoted}]`,
      expected: `{${escaped}}`,
      found: `{${quoted}}`,
    }]);
    expect(scan(invisible, [literal])).toMatchObject([{
      message: `scan set mismatch on $.value — missing: [${quoted}]; unexpected: [${escaped}]`,
      expected: `{${quoted}}`,
      found: `{${escaped}}`,
    }]);
    expect(scan(invisible, [invisible])).toEqual([]);
    expect(scan(literal, [literal])).toEqual([]);
  });
});
