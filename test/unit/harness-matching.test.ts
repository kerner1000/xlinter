import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRule, type ReportInput } from "../../src/index.js";
import { runFixtureCase } from "../../src/testing/harness.js";

interface ExpectedMatcher {
  file: string;
  kind?: string;
  line?: number;
  messageIncludes?: string;
  nodeId?: string;
  docPath?: string;
  embeddedIn?: string;
}

describe("fixture finding bipartite matching", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-match-"));
    await writeFile(path.join(dir, "a.md"), "alpha\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(actual: readonly ReportInput[], expectedFindings: readonly ExpectedMatcher[]) {
    const rule = defineRule({
      type: "match-probe",
      meta: {
        summary: "Emit fixed findings for harness matching tests",
        docs: "https://example.com/match-probe",
        defaultSeverity: "error",
        remediation: "Fix the reported issue.",
        optionsSchema: z.unknown(),
        onUnobservable: "error",
      },
      check(ctx) {
        for (const f of actual) {
          ctx.report(f);
        }
      },
    });
    await writeFile(
      path.join(dir, "case.yaml"),
      JSON.stringify({ expected: { outcome: "error", findings: expectedFindings } }),
    );
    return runFixtureCase(rule, dir);
  }

  it("matches when a general expected entry precedes a more specific one", async () => {
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "first" },
      { kind: "absence", locator: { file: "a.md", line: 2 }, message: "second" },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md" },
      { file: "a.md", line: 1, kind: "mismatch" },
    ];
    expect((await run(actual, expected)).problems).toEqual([]);
  });

  it("matches equal-specificity overlapping matchers regardless of order", async () => {
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "first" },
      { kind: "mismatch", locator: { file: "a.md", line: 2 }, message: "second" },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md", kind: "mismatch" },
      { file: "a.md", line: 1 },
    ];
    expect((await run(actual, expected)).problems).toEqual([]);
  });

  it("finds a bijection requiring a multi-hop augmenting path", async () => {
    // E0 -> {F0, F1}, E1 -> {F1, F2}, E2 -> {F0}
    // Greedy/1-hop fails: E0->F0, E1->F1 leaves E2 stranded unless E0 shifts to F1 and E1 shifts to F2.
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "p" },
      { kind: "mismatch", locator: { file: "a.md", line: 2 }, message: "pq" },
      { kind: "absence", locator: { file: "a.md", line: 3 }, message: "q" },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md", kind: "mismatch" },
      { file: "a.md", messageIncludes: "q" },
      { file: "a.md", line: 1 },
    ];
    expect((await run(actual, expected)).problems).toEqual([]);
  });

  it("rejects duplicate expected matchers when only one actual finding exists", async () => {
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "only one" },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md", kind: "mismatch" },
      { file: "a.md", kind: "mismatch" },
    ];
    const { problems } = await run(actual, expected);
    expect(problems).toEqual([
      `expected finding not produced: ${JSON.stringify({ file: "a.md", kind: "mismatch" })}`,
    ]);
  });

  it("rejects over-reporting when more actual findings than expected exist", async () => {
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "first" },
      { kind: "mismatch", locator: { file: "a.md", line: 2 }, message: "extra" },
    ];
    const expected: ExpectedMatcher[] = [{ file: "a.md", kind: "mismatch" }];
    const { problems } = await run(actual, expected);
    expect(problems).toEqual(["unexpected finding: a.md:2 [mismatch] extra"]);
  });

  it("rejects equal-cardinality sets when no bijection exists (Hall violation)", async () => {
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "one" },
      { kind: "absence", locator: { file: "a.md", line: 2 }, message: "two" },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md", kind: "mismatch" },
      { file: "a.md", line: 1 },
    ];
    const { problems } = await run(actual, expected);
    expect(problems).toEqual([
      `expected finding not produced: ${JSON.stringify({ file: "a.md", line: 1 })}`,
      "unexpected finding: a.md:2 [absence] two",
    ]);
  });

  it("reports only the minimal unmatched findings on a partial mismatch", async () => {
    const actual: ReportInput[] = [
      { kind: "mismatch", locator: { file: "a.md", line: 1 }, message: "one" },
      { kind: "absence", locator: { file: "a.md", line: 2 }, message: "two" },
      { kind: "other", locator: { file: "b.md", line: 3 }, message: "surprise" },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md" },
      { file: "a.md", line: 1 },
      { file: "c.md" },
    ];
    const { problems } = await run(actual, expected);
    expect(problems).toEqual([
      `expected finding not produced: ${JSON.stringify({ file: "c.md" })}`,
      "unexpected finding: b.md:3 [other] surprise",
    ]);
  });

  it("respects optional locator fields (nodeId, docPath, embeddedIn, messageIncludes)", async () => {
    const actual: ReportInput[] = [
      {
        kind: "mismatch",
        locator: { file: "a.md", nodeId: "n1", docPath: "$.items[0]", embeddedIn: "$.code" },
        message: "alpha detail",
      },
      {
        kind: "mismatch",
        locator: { file: "a.md", nodeId: "n2", docPath: "$.items[1]" },
        message: "beta detail",
      },
    ];
    const expected: ExpectedMatcher[] = [
      { file: "a.md", kind: "mismatch" },
      {
        file: "a.md",
        nodeId: "n1",
        docPath: "$.items[0]",
        embeddedIn: "$.code",
        messageIncludes: "alpha",
      },
    ];
    expect((await run(actual, expected)).problems).toEqual([]);

    const mismatch = await run(actual, [
      { file: "a.md", kind: "mismatch" },
      { file: "a.md", nodeId: "n1", embeddedIn: "$.other" },
    ]);
    expect(mismatch.problems).toEqual([
      `expected finding not produced: ${JSON.stringify({ file: "a.md", nodeId: "n1", embeddedIn: "$.other" })}`,
      'unexpected finding: a.md [mismatch] beta detail (nodeId: "n2", docPath: "$.items[1]")',
    ]);
  });

  it("distinguishes unexpected findings on the same line in different carriers", async () => {
    const actual: ReportInput[] = [
      {
        kind: "mismatch",
        locator: { file: "a.md", line: 1, docPath: "$.port", embeddedIn: "$.items[0]" },
        message: "wrong port",
      },
      {
        kind: "mismatch",
        locator: { file: "a.md", line: 1, docPath: "$.port", embeddedIn: "$.items[1]" },
        message: "wrong port",
      },
    ];
    const { problems } = await run(actual, []);
    expect(problems).toEqual([
      'unexpected finding: a.md:1 [mismatch] wrong port (docPath: "$.port", embeddedIn: "$.items[0]")',
      'unexpected finding: a.md:1 [mismatch] wrong port (docPath: "$.port", embeddedIn: "$.items[1]")',
    ]);
  });

  it("shows an empty node ID and quotes the actual locator values", async () => {
    const { problems } = await run([{
      kind: "absence",
      locator: { file: "a.md", nodeId: "", docPath: '$["port"]', embeddedIn: "$.config" },
      message: "missing port",
    }], []);
    expect(problems).toEqual([
      'unexpected finding: a.md [absence] missing port (nodeId: "", docPath: "$[\\"port\\"]", embeddedIn: "$.config")',
    ]);
  });
});
