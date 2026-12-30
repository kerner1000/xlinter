import { expect, it } from "vitest";
import type { ReportInput } from "../../src/rule/types.js";
import { assertion, runAssertion } from "../../src/rules/shared/asserts.js";
import { parseStructured } from "../../src/structured/parse.js";

function check(yaml: string, checks: object, path = "$.env"): ReportInput[] {
  const file = "data.yaml";
  const root = parseStructured(file, yaml, "yaml").roots[0]!;
  const findings: ReportInput[] = [];
  runAssertion((finding) => findings.push(finding), file, root, assertion.parse({ path, ...checks }));
  return findings;
}

it.each([
  { regex: "^\\[object Object\\]$" },
  { contains: "Object" },
  { notContains: "secret" },
  { notMatch: "secret" },
  { containsCount: { substring: "Object", eq: 1 } },
  { scan: { extract: "Object", minCount: 1 } },
])("rejects a mapping for %j without printing its contents", (checks) => {
  const findings = check("env: { TOKEN: secret }", checks);
  expect(findings).toMatchObject([{
    kind: "mismatch",
    locator: { file: "data.yaml", line: 1, docPath: "$.env" },
    remediation: expect.stringContaining("$.env.TOKEN"),
  }]);
  expect(JSON.stringify(findings)).not.toContain("secret");
});

it.each([
  "{ toString: x }", "[{ toString: x }]", "[a, [b, c]]", "&map { self: *map }", "&seq [*seq]",
  "!!binary YWJj", "!!omap [a: 1]", "!!set {a, b}", "[!!timestamp 2001-12-14T21:59:43Z]",
])("reports one mismatch per value for combined text checks on %s", (value) => {
  expect(check("env: " + value, {
    regex: ".*", notContains: "secret", scan: { extract: "missing", minCount: 1, setEq: ["missing"] },
  })).toMatchObject([{ kind: "mismatch", locator: { docPath: "$.env" } }]);
});

it("keeps independent structural findings and checks later text values", () => {
  const findings = check("env: [{toString: x}, secret]", {
    eq: "secret", enum: ["secret"], containsElement: "secret", notContains: "secret",
  }, "$.env[*]");
  expect(findings).toMatchObject([
    { kind: "mismatch", message: expect.stringContaining("wrong value") },
    { kind: "mismatch", message: expect.stringContaining("allowed values") },
    { kind: "absence", message: expect.stringContaining("required element") },
    { kind: "mismatch", locator: { docPath: "$.env[0]" } },
    { kind: "absence", locator: { docPath: "$.env[1]" } },
    { kind: "forbidden", locator: { docPath: "$.env[1]" } },
  ]);
});

it("scans eligible siblings in order and anchors their findings on eligible inputs", () => {
  const scan = { extract: ".+", first: { eq: "a" }, each: { notContains: "b" }, setEq: ["a", "b"], minCount: 3 };
  expect(check("env: [{toString: x}, a, b]", { scan }, "$.env[*]")).toMatchObject([
    { kind: "mismatch", locator: { docPath: "$.env[0]" } },
    { kind: "absence", found: "2", locator: { docPath: "$.env[1]" } },
    { kind: "forbidden", locator: { docPath: "$.env[2]" } },
  ]);
  expect(check("env: []", { scan }, "$.env[*]")).toMatchObject([
    { kind: "absence", found: "0" }, { kind: "mismatch", found: "{}" },
  ]);
});

it("preserves whole-array scan set equality across reordering but catches a missing range", () => {
  const scan = { extract: String.raw`[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+`, setEq: ["192.0.2.0/24", "198.51.100.0/24"] };
  expect(check("env: [198.51.100.0/24, 192.0.2.0/24]", { scan })).toEqual([]);
  expect(check("env: [192.0.2.0/24, 192.0.2.0/24]", { scan })).toMatchObject([{
    kind: "mismatch", message: expect.stringContaining("scan set mismatch on $.env — missing: [198.51.100.0/24]"),
  }]);
});
