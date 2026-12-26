import { describe, expect, it } from "vitest";
import { formatHuman } from "../../src/cli/formats/human.js";
import type { Finding, Locator, RunResult } from "../../src/index.js";

/** A plugin in plain JavaScript can put any value into a field that is typed as a string. */
type Untyped<T> = { [K in keyof T]?: unknown };

interface Input {
  finding?: Untyped<Finding>;
  locator?: Untyped<Locator>;
  note?: unknown;
  reason?: unknown;
}

function lines({ finding, locator, note, reason }: Input): string[] {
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
  return formatHuman(result as unknown as RunResult).split("\n");
}

const nullProto = Object.assign(Object.create(null) as object, { a: 1 });
const cyclic: Record<string, unknown> = { a: 1 };
cyclic["self"] = cyclic;
const no = () => { throw new Error("no"); };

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
