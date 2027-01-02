import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { formatHuman } from "../../src/cli/formats/human.js";
import { formatJson } from "../../src/cli/formats/json.js";
import { aggregate } from "../../src/engine/aggregate.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { Finding, Locator, RunResult } from "../../src/index.js";
import { fileNameRule } from "../../src/rules/file-name/rule.js";
import { firstHeadingRule } from "../../src/rules/first-heading/rule.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";

/** A plugin in plain JavaScript can put any value into a field that is typed as a string. */
type Untyped<T> = { [K in keyof T]?: unknown };

interface Input {
  finding?: Untyped<Finding>;
  locator?: Untyped<Locator>;
  note?: unknown;
  reason?: unknown;
}

function example({ finding, locator, note, reason }: Input): RunResult {
  const result = {
    schemaVersion: 1,
    findings: [{
      ruleId: "local/r", ruleType: "p:r", severity: "error", kind: "other", message: "m",
      remediation: "fix it", ...finding, locator: { file: "a.md", ...locator },
    }],
    notes: note === undefined ? [] : [{ message: note }],
    instances: reason === undefined ? [] : [{
      ruleId: "local/r", ruleType: "p:r", outcome: "skipped", findingCount: 0, targetsMatched: 1, reason,
    }],
    summary: { errors: 1, warns: 0, notes: 0, instances: 1, pass: 0, na: 0, skipped: 0 },
    failed: true,
  };
  return result as unknown as RunResult;
}

function lines(input: Input): string[] {
  return formatHuman(example(input)).split("\n");
}

const nullProto = Object.assign(Object.create(null) as object, { a: 1 });
const cyclic: Record<string, unknown> = { a: 1 };
cyclic["self"] = cyclic;
const no = () => { throw new Error("no"); };

describe("human file names", () => {
  it.each([
    ["bad\nname.md", "bad\\nname.md"],
    ["bad\tname.md", "bad\\tname.md"],
    ["Bad Name.md", "Bad Name.md"],
  ])("prints %j on one line and preserves the original finding", async (file, display) => {
    const root = { absPath: "/virtual/docs", kind: "repo" };
    const invocation = await runInstanceForTesting(
      fileNameRule,
      {
        id: "local/names", type: "file-name", enabled: true, onEmpty: "na",
        params: {}, definedIn: "/virtual/.xlinter.yaml",
      },
      fileNameRule.meta.optionsSchema.parse({ pattern: "^[a-z]+\\.md$" }),
      root,
      [{ root, relPath: file, absPath: "/virtual/docs/" + file, nodeType: "file" }],
      realServices(),
    );
    const result = aggregate([{ ...invocation, root: "docs" }], [], "error", { emitRoot: true });
    const output = formatHuman(result).split("\n");
    expect(output[0]).toBe(
      `docs/${display}: [error] local/names — file name "${display}" does not match the required pattern`,
    );
    expect(output[1]).toBe(`    expected: ^[a-z]+\\.md$  found: ${display}`);
    expect(result.findings).toMatchObject([{
      locator: { file }, found: file, message: `file name "${file}" does not match the required pattern`,
    }]);
  });

  it("keeps multiline plugin messages while escaping the joined location", () => {
    const output = lines({
      finding: { root: "docs\t2026", message: "first line\nsecond line" },
      locator: { file: "a\nb.md", line: 2 },
    });
    expect(output.slice(0, 2)).toEqual([
      "docs\\t2026/a\\nb.md:2: [error] local/r — first line",
      "second line",
    ]);
  });

  it.each([
    ["bad\nname.md", "bad\\nname.md", "^bad\nname$", "^bad\\nname$"],
    ["bad\tname.md", "bad\\tname.md", "^bad\tname$", "^bad\\tname$"],
    ["bad\u001b[31mname.md", "bad\\u001b[31mname.md", "^bad\u001b\\[31mname$", "^bad\\u001b\\[31mname$"],
    ["Bad Name.md", "Bad Name.md", "^Bad Name$", "^Bad Name$"],
  ])(
    "escapes control characters in first-heading expected for %j in human output and keeps JSON raw",
    async (file, displayFile, rawExpected, displayExpected) => {
      const root = { absPath: "/virtual", kind: "repo" };
      const baseServices = realServices();
      const entry = {
        id: "local/title", type: "first-heading", enabled: true, onEmpty: "na" as const,
        params: {}, definedIn: "/virtual/.xlinter.yaml",
      };
      const options = firstHeadingRule.meta.optionsSchema.parse({ pattern: "^${stem}$" });
      const target = { root, relPath: file, absPath: "/virtual/" + file, nodeType: "file" as const };

      for (const [content, kind, found] of [
        ["No heading here.\n", "absence", "no H1"],
        ["# Wrong\n", "mismatch", "Wrong"],
      ] as const) {
        const invocation = await runInstanceForTesting(
          firstHeadingRule, entry, options, root, [target],
          { ...baseServices, fs: { ...baseServices.fs, readText: async () => content } },
        );
        const result = aggregate([invocation], [], "error");
        const output = formatHuman(result).split("\n");
        expect(output[0]).toMatch(new RegExp(`^${displayFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:1: `));
        expect(output[1]).toBe(`    expected: ${displayExpected}  found: ${found}`);
        expect(result.findings).toMatchObject([{ kind, locator: { file, line: 1 }, expected: rawExpected, found }]);
        expect((JSON.parse(formatJson(result)) as RunResult).findings).toMatchObject([
          { kind, locator: { file, line: 1 }, expected: rawExpected, found },
        ]);
      }
    },
  );
});

describe("human document locations", () => {
  it("distinguishes the same unlocatable key across two YAML documents", async () => {
    const fixture = new URL(
      "../../src/rules/nodes/fixtures/invalid/order-collection-key-collision/data.yaml",
      import.meta.url,
    );
    const data = await readFile(fixture, "utf8");
    const root = { absPath: "/virtual", kind: "repo" };
    const services = realServices();
    const invocation = await runInstanceForTesting(
      nodesRule,
      {
        id: "local/example", type: "nodes", enabled: true, onEmpty: "na",
        params: {}, definedIn: "/virtual/.xlinter.yaml",
      },
      nodesRule.meta.optionsSchema.parse({
        parse: "yaml-multi", select: "$", assert: [{ path: "$['[ a ]']", eq: "old" }],
      }),
      root,
      [{ root, relPath: "multi.yaml", absPath: "/virtual/multi.yaml", nodeType: "file" }],
      { ...services, fs: { ...services.fs, readText: async () => [data, data].join("\n---\n") } },
    );
    const result = aggregate([invocation], [], "error");
    expect(result.findings.map((f) => f.locator)).toEqual([
      { file: "multi.yaml", docPath: "$['[ a ]']", docIndex: 0 },
      { file: "multi.yaml", docPath: "$['[ a ]']", docIndex: 1 },
    ]);
    expect(formatHuman(result).split("\n").filter((line) => line.startsWith("multi.yaml"))).toEqual([
      "multi.yaml (document 1): [error] local/example — $['[ a ]'] has the wrong value at $['[ a ]']",
      "multi.yaml (document 2): [error] local/example — $['[ a ]'] has the wrong value at $['[ a ]']",
    ]);
  });

  it("keeps the existing location when a line is available or the index is absent", () => {
    expect(lines({ locator: { line: 3, docIndex: 1 } })).toEqual(lines({ locator: { line: 3 } }));
    expect(lines({ locator: { docPath: "$" } })[0]).toBe("a.md: [error] local/r — m at $");
  });

  it("ignores malformed document indices without coercing them", () => {
    for (const docIndex of [-1, 0.5, "1", Symbol("bad"), 1n, { toString: no }]) {
      expect(lines({ locator: { docIndex } })).toEqual(lines({}));
    }
  });

  it("keeps the file when a plugin's document index getter throws", () => {
    const result = example({});
    Object.defineProperty(result.findings[0]!.locator, "docIndex", { get: no });
    expect(formatHuman(result)).toBe(formatHuman(example({})));
  });
});

const values: [name: string, value: unknown, text: string][] = [
  ["a number", 5, "5"],
  ["a boolean", true, "true"],
  ["an object", { a: 1 }, '{"a":1}'],
  ["an object without a prototype", nullProto, '{"a":1}'],
  ["a symbol", Symbol("s"), "Symbol(s)"],
  ["an array", ["a", "b"], "a,b"],
  ["an array of objects", [{ a: 1 }, { b: 2 }], '[{"a":1},{"b":2}]'],
  ["an array of objects without a prototype", [nullProto], '[{"a":1}]'],
  ["an error about an object", new Error(String({})), "Error: [object Object]"],
  ["a regular expression", /^a$/, "/^a$/"],
  ["a cyclic object", cyclic, '{"a":1,"self":[Circular]}'],
  ["control characters in an array", ["\u001b\n\u009b"], "\\u001b\\n\\u009b"],
  ["control characters in an object", { a: "\u009b" }, '{"a":"\\u009b"}'],
  ["an object with a throwing getter", Object.defineProperty({}, "x", { enumerable: true, get: no }), "[object Object]"],
  ["an object that cannot be converted", { toString: no, toJSON: no }, "<unprintable value>"],
];

describe("formatHuman with a value that is not a string", () => {
  it.each(values)("prints %s in every field it reads", (_name, value, text) => {
    expect(lines({ finding: { found: value } })).toContain(`    expected: -  found: ${text}`);
    expect(lines({ finding: { expected: value } })).toContain(`    expected: ${text}  found: -`);
    expect(lines({ finding: { message: value } })).toContain(`a.md: [error] local/r — ${text}`);
    expect(lines({ finding: { remediation: value } })).toContain(`    fix: ${text}`);
    expect(lines({ finding: { repairHint: value } })).toContain(`    run: ${text}`);
    expect(lines({ locator: { line: value } })).toContain(`a.md:${text}: [error] local/r — m`);
    expect(lines({ locator: { docPath: value } })).toContain(`a.md: [error] local/r — m at ${text}`);
    expect(lines({ locator: { embeddedIn: value } })).toContain(`    in embedded content at ${text}`);
    expect(lines({ note: value })).toContain(`NOTE: ${text}`);
    expect(lines({ reason: value })).toContain(`skipped: local/r (${text})`);
  });

  it.each(values)("ignores %s as column or fix", (_name, value) => {
    expect(lines({ finding: { fix: value }, locator: { column: value } })).toEqual(lines({}));
  });

  it("prints null as a missing expected or found value", () => {
    expect(lines({ finding: { expected: null, found: null } })).toContain("    expected: -  found: -");
  });
});

it("escapes control characters in a found string and leaves other strings as they are", () => {
  const raw = "a\u001b\u009b\tb";
  expect(lines({
    finding: { message: raw, expected: raw, found: raw, remediation: raw, repairHint: raw },
    locator: { line: 3, docPath: raw, embeddedIn: raw },
    note: raw,
    reason: raw,
  })).toEqual([
    `a.md:3: [error] local/r — ${raw} at ${raw}`,
    `    in embedded content at ${raw}`,
    `    expected: ${raw}  found: a\\u001b\\u009b\\tb`,
    `    fix: ${raw}`,
    `    run: ${raw}`,
    "",
    `NOTE: ${raw}`,
    "",
    `skipped: local/r (${raw})`,
    "",
    "FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)",
  ]);
});
