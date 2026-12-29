import { expect, it } from "vitest";
import type { ReportInput } from "../../src/rule/types.js";
import { assertion, runAssertion } from "../../src/rules/shared/asserts.js";
import { parseStructured } from "../../src/structured/parse.js";

it("compares distinct scan members and reports both differences in UTF-16 order", () => {
  const file = "data.yaml";
  const doc = parseStructured(file, JSON.stringify({ value: "z z a 😀 😀 b, c" }), "yaml");
  function scan(setEq: string[]): ReportInput[] {
    const check = assertion.parse({ path: "$.value", scan: { extract: "[^ ]+", setEq } });
    const findings: ReportInput[] = [];
    runAssertion((finding) => findings.push(finding), file, doc.roots[0]!, check);
    return findings;
  }

  // The emoji's leading surrogate sorts before U+E000 by code unit, despite its higher code point.
  expect(scan(["a", "a", "\ue000", "q", "q", "A", "😁"])).toEqual([
    {
      kind: "mismatch",
      message: 'scan set mismatch on $.value — missing: [A, q, 😁, \ue000]; unexpected: ["b,", c, z, 😀]',
      locator: { file, docPath: "$.value", line: 1, column: 10 },
      expected: "{A, a, q, 😁, \ue000}",
      found: '{a, "b,", c, z, 😀}',
    },
  ]);
  expect(scan(["c", "z", "a", "b,", "😀", "😀"])).toEqual([]);
  expect(scan(["c", "z", "a", "b,", "q"])).toMatchObject([
    { message: "scan set mismatch on $.value — missing: [q]; unexpected: [😀]" },
  ]);
});
