import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { textRule } from "../../src/rules/text/rule.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/text/fixtures/invalid/", import.meta.url);

it.each([
  ["blank-line-missing", {
    kind: "absence",
    locator: { file: "message.txt" },
    message: "no line matches required pattern /^$/",
    expected: "a line matching /^$/",
    found: "no match",
    remediation: "Add or change a line so it matches the required pattern.",
  }],
  ["blank-line", {
    kind: "forbidden",
    locator: { file: "hosts.txt", line: 2 },
    message: "line matches forbidden pattern /^$/",
    expected: "no line matching /^$/",
    found: "",
    remediation: "Remove or change the matching line so it no longer matches the forbidden pattern.",
  }],
  ["missing-heading", { kind: "absence", remediation: textRule.meta.remediation }],
  ["forbidden-substring", { kind: "forbidden", remediation: textRule.meta.remediation }],
] as const)("gives the appropriate text remediation for %s", async (name, finding) => {
  const { result } = await runFixtureCase(textRule, fileURLToPath(new URL(name, fixtures)));
  expect(result.findings).toMatchObject([finding]);
});
