import { expect, it } from "vitest";
import type { ReportInput } from "../../src/rule/types.js";
import { assertion, runAssertion } from "../../src/rules/shared/asserts.js";
import { parseStructured } from "../../src/structured/parse.js";

/** Run each assertion against a YAML document. `path` defaults to `$.env`. */
function check(yaml: string, ...asserts: object[]): ReportInput[] {
  const file = "data.yaml";
  const root = parseStructured(file, yaml, "yaml").roots[0]!;
  const findings: ReportInput[] = [];
  for (const a of asserts) {
    runAssertion((finding) => findings.push(finding), file, root, assertion.parse({ path: "$.env", ...a }));
  }
  return findings;
}

const textChecks = [
  { regex: "^\\[object Object\\]$" }, { contains: "Object" }, { notContains: "secret" }, { notMatch: "secret" },
  { containsCount: { substring: "Object", eq: 1 } }, { scan: { extract: "Object", minCount: 1 } },
];
const unsupported = [
  ["{ TOKEN: secret }", "mapping", "$.env.TOKEN"], ["[secret, b]", "array", "$.items[*]"], ["[]", "array", "containsElement"],
] as const;

it.each(unsupported.flatMap((input) => textChecks.map((checks) => [...input, checks] as const)))(
  "rejects %s as a %s, advising %s, for %j without printing its contents",
  (value, found, advice, checks) => {
    const findings = check("env: " + value, checks);
    expect(findings).toMatchObject([{
      kind: "mismatch", found, expected: "a string, number, boolean or null",
      locator: { file: "data.yaml", line: 1, docPath: "$.env" },
      remediation: expect.stringContaining(advice),
    }]);
    expect(JSON.stringify(findings)).not.toContain("secret");
  },
);

it.each([
  "{ toString: x }", "[{ toString: x }]", "[a, [b, c]]", "&map { self: *map }", "&seq [*seq]",
  "!!binary YWJj", "!!omap [a: 1]", "!!set {a, b}", "[!!timestamp 2001-12-14T21:59:43Z]",
  "[a, b]", "[]", "[a, null, true, 2]", "[.nan, .inf]",
])("reports one mismatch per value for combined text checks on %s", (value) => {
  expect(check("env: " + value, {
    regex: ".*", notContains: "secret", scan: { extract: "missing", minCount: 1, setEq: ["missing"] },
  })).toMatchObject([{ kind: "mismatch", locator: { docPath: "$.env" } }]);
});

it.each([["a,b", "a,b"], ["1.0", "1"], ["true", "true"], ["null", "null"], ["~", "null"]])(
  "keeps reading the scalar %s as the text %s",
  (value, text) => {
    const regex = `^${text}$`;
    const passing = { regex, contains: text, containsCount: { substring: text, eq: 1 }, scan: { extract: regex, minCount: 1 } };
    expect(check("env: " + value, passing)).toEqual([]);
    expect(check("env: " + value, { notContains: text, notMatch: regex }).map((f) => f.kind)).toEqual(["forbidden", "forbidden"]);
  },
);

it("does not match across a synthetic comma and keeps element boundaries", () => {
  for (const checks of [{ contains: "a,b" }, { regex: "^a,b$" }, { notMatch: "a,b" }, { containsCount: { substring: ",", eq: 1 } }]) {
    expect(check("env: [a, b]", checks)).toMatchObject([{ kind: "mismatch", found: "array" }]);
  }
  expect(check("env: [a, b]", { path: "$.env[*]", regex: "^[ab]$", notMatch: "," })).toEqual([]);
  const boundary = { eq: ["a,b", "c"], containsElement: "a,b" };
  expect(check('env: ["a,b", c]', boundary)).toEqual([]);
  expect(check('env: [a, "b,c"]', boundary)).toMatchObject([{ kind: "mismatch" }, { kind: "absence" }]);
});

it("keeps independent structural findings and checks later text values", () => {
  const findings = check("env: [{toString: x}, secret]", {
    path: "$.env[*]", eq: "secret", enum: ["secret"], containsElement: "secret", notContains: "secret",
  });
  expect(findings).toMatchObject([
    { kind: "mismatch", message: expect.stringContaining("wrong value") },
    { kind: "mismatch", message: expect.stringContaining("allowed values") },
    { kind: "absence", message: expect.stringContaining("required element") },
    { kind: "mismatch", locator: { docPath: "$.env[0]" } },
    { kind: "absence", locator: { docPath: "$.env[1]" } },
    { kind: "forbidden", locator: { docPath: "$.env[1]" } },
  ]);
  const structural = { eq: ["a", "b"], enum: [["a", "b"]], containsElement: "a" };
  expect(check("env: [a, b]", { ...structural, contains: "a" })).toMatchObject([{ kind: "mismatch", found: "array" }]);
});

it("scans eligible siblings in order and anchors their findings on eligible inputs", () => {
  const scan = { extract: ".+", first: { eq: "a" }, each: { notContains: "b" }, setEq: ["a", "b"], minCount: 3 };
  expect(check("env: [{toString: x}, a, b]", { path: "$.env[*]", scan })).toMatchObject([
    { kind: "mismatch", locator: { docPath: "$.env[0]" } },
    { kind: "absence", found: "2", locator: { docPath: "$.env[1]" } },
    { kind: "forbidden", locator: { docPath: "$.env[2]" } },
  ]);
  expect(check("env: []", { path: "$.env[*]", scan })).toMatchObject([
    { kind: "absence", found: "0" }, { kind: "mismatch", found: "{}" },
  ]);
});

it("checks a required set of ranges per element behind an index presence check", () => {
  const ranges = ["192.0.2.0/25", "192.0.2.128/25", "198.51.100.0/24", "203.0.113.0/24"];
  const scan = { extract: String.raw`[0-9]+(\.[0-9]+){3}/[0-9]+`, setEq: ranges };
  const migrated = (yaml: string) =>
    check(yaml, { path: "$.env[0]", required: true }, { path: "$.env[*]", scan }).map((f) => f.message);
  const absent = "required value $.env[0] is missing";
  const set = (missing: string, unexpected = "") =>
    `scan set mismatch on $.env[*] — missing: [${missing}]; unexpected: [${unexpected}]`;
  const all = ranges.join(", ");
  expect(migrated(`env: [${[...ranges].reverse().join(", ")}]`)).toEqual([]);
  expect(migrated(`env: [${ranges.slice(0, 3).join(", ")}, ${ranges[0]}]`)).toEqual([set(ranges[3]!)]);
  expect(migrated(`env: [${all}, 192.0.2.64/26]`)).toEqual([set("", "192.0.2.64/26")]);
  // A wildcard also visits mapping values, so only the index check rejects this shape.
  expect(migrated(`env: { ${ranges.map((r, i) => `k${i}: ${r}`).join(", ")} }`)).toEqual([absent]);
  for (const yaml of ["env: []", "other: 1", `env: ${ranges[0]}`]) {
    expect(migrated(yaml)).toEqual([absent, set(all)]);
  }
  expect(check(`env: [${all}]`, { scan })).toMatchObject([{ kind: "mismatch", found: "array" }]);
});
