import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { ReportInput } from "../../src/rule/types.js";
import { assertion, runAssertion, type scanSchema } from "../../src/rules/shared/asserts.js";
import { parseStructured } from "../../src/structured/parse.js";

function scan(value: string, options: z.input<typeof scanSchema>): ReportInput[] {
  const file = "data.yaml";
  const doc = parseStructured(file, JSON.stringify({ value }), "yaml");
  const check = assertion.parse({ path: "$.value", scan: options });
  const findings: ReportInput[] = [];
  runAssertion((finding) => findings.push(finding), file, doc.roots[0]!, check);
  return findings;
}

describe("scan minimum diagnostics", () => {
  it("counts only the match with a participating capture group", () => {
    const extract = "--port(?:=([0-9]+))?";
    expect(scan("--port=80 --port", { extract, group: 1, minCount: 2 })).toMatchObject([
      {
        kind: "absence",
        message: `scan /${extract}/ on $.value yielded 1 extraction, expected at least 2`,
        locator: { file: "data.yaml", line: 1, docPath: "$.value" },
        expected: ">= 2 extractions",
        found: "1",
      },
    ]);
  });

  it("counts nonempty pieces of a single match and accepts the exact minimum", () => {
    const options = { extract: ".+", split: "," };
    const value = "read, , write";
    expect(scan(value, { ...options, minCount: 3 })).toMatchObject([
      {
        message: "scan /.+/ on $.value yielded 2 extractions, expected at least 3",
        expected: ">= 3 extractions",
        found: "2",
      },
    ]);
    expect(scan(value, { ...options, minCount: 2 })).toEqual([]);
  });

  it("reports zero extractions and a singular minimum", () => {
    expect(scan("read", { extract: "write", minCount: 1 })).toMatchObject([
      {
        message: "scan /write/ on $.value yielded 0 extractions, expected at least 1",
        expected: ">= 1 extraction",
        found: "0",
      },
    ]);
  });
});
