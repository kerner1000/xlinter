import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { builtinRules, type RuleDescriptor, type RuleOutcome } from "../src/index.js";
import { fileNameRule } from "../src/rules/file-name/rule.js";
import { nodesRule } from "../src/rules/nodes/rule.js";
import { listFixtureCases, runFixtureCase } from "../src/testing/harness.js";

/**
 * Fixture-first, mechanically enforced: every builtin rule type must ship at
 * least one valid and one invalid fixture case under
 * src/rules/<type>/fixtures/{valid,invalid}/<case>/, and every case must run
 * clean through the published harness (over-reporting fails too).
 *
 * The harness does not look at the directory a case is in, and `expected`
 * defaults to a pass with no findings, so a case under invalid/ can expect
 * nothing. The directory is checked here, against the outcome the case ends in.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fixturesDirFor(type: string): string {
  return path.join(repoRoot, "src", "rules", type, "fixtures");
}

/**
 * The outcomes a case may end in under each directory, and the ones that make
 * it the rule's case of that kind. An error or a warning outranks every other
 * outcome, so a case that ends in na or skipped reported neither. It may sit
 * under valid/, but it does not show the rule accepting an input.
 */
const KINDS: Record<"valid" | "invalid", { allowed: readonly RuleOutcome[]; counted: readonly RuleOutcome[] }> = {
  valid: { allowed: ["pass", "na", "skipped"], counted: ["pass"] },
  invalid: { allowed: ["error", "warn"], counted: ["error", "warn"] },
};

/** Why the cases under `fixturesDir` do not give `rule` a valid and an invalid case; empty when they do. */
async function fixtureKindProblems(rule: RuleDescriptor<unknown>, fixturesDir: string): Promise<string[]> {
  const cases = await listFixtureCases(fixturesDir);
  const problems: string[] = [];
  for (const kind of ["valid", "invalid"] as const) {
    const { allowed, counted } = KINDS[kind];
    let count = 0;
    for (const dir of cases[kind]) {
      const outcome = (await runFixtureCase(rule, dir)).result.instances[0]?.outcome;
      // A case the harness could not run has no outcome. Its own test reports why.
      if (outcome === undefined) continue;
      if (!allowed.includes(outcome)) {
        problems.push(
          `${kind}/${path.basename(dir)} ends in ${outcome}; a case under ${kind}/ must end in ${allowed.join(" or ")}`,
        );
      }
      if (counted.includes(outcome)) count += 1;
    }
    if (count === 0) {
      problems.push(`rule type "${rule.type}" has no ${kind} fixture case that ends in ${counted.join(" or ")}`);
    }
  }
  return problems;
}

it("reports prototype config keys in fixture options", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-proto-"));
  try {
    await writeFile(path.join(dir, "case.yaml"), `options:
  parse: yaml
  select: "$"
  assert: [{path: "$.name", required: true}]
  __proto__: 1
expected: {}
`);
    const result = await runFixtureCase(nodesRule as RuleDescriptor<unknown>, dir);
    expect(result.problems).toEqual([expect.stringContaining("options.__proto__")]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("fixture kinds", () => {
  const rule = fileNameRule as RuleDescriptor<unknown>;
  const passes = { options: { pattern: "^ok$" }, expected: {} };
  const fails = { options: { pattern: "^no$" }, expected: { outcome: "error", findings: [{ file: "ok" }] } };
  const matchesNothing = { options: { pattern: "^ok$" }, include: ["*.none"], expected: { outcome: "na" } };
  const noValid = 'rule type "file-name" has no valid fixture case that ends in pass';
  const noInvalid = 'rule type "file-name" has no invalid fixture case that ends in error or warn';

  /** The kind problems of a fixtures tree whose cases each hold one file named `ok`. */
  async function problemsFor(cases: Record<string, object>, harnessAccepts = true): Promise<string[]> {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-kinds-"));
    try {
      for (const [name, spec] of Object.entries(cases)) {
        const caseDir = path.join(dir, name);
        await mkdir(caseDir, { recursive: true });
        await writeFile(path.join(caseDir, "case.yaml"), JSON.stringify(spec));
        await writeFile(path.join(caseDir, "ok"), "");
        // When the harness accepts every case, only the kind check can reject one.
        expect((await runFixtureCase(rule, caseDir)).problems.length === 0).toBe(harnessAccepts);
      }
      return await fixtureKindProblems(rule, dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("accepts a passing valid case and a failing invalid case", async () => {
    expect(await problemsFor({ "valid/ok": passes, "invalid/bad": fails })).toEqual([]);
  });

  it("rejects a passing case under invalid/", async () => {
    expect(await problemsFor({ "valid/ok": passes, "invalid/vacuous": passes })).toEqual([
      "invalid/vacuous ends in pass; a case under invalid/ must end in error or warn",
      noInvalid,
    ]);
  });

  it("rejects a failing case under valid/", async () => {
    expect(await problemsFor({ "valid/bad": fails, "invalid/bad": fails })).toEqual([
      "valid/bad ends in error; a case under valid/ must end in pass or na or skipped",
      noValid,
    ]);
  });

  it("rejects a case that matched no target under invalid/", async () => {
    expect(await problemsFor({ "valid/ok": passes, "invalid/unmatched": matchesNothing })).toEqual([
      "invalid/unmatched ends in na; a case under invalid/ must end in error or warn",
      noInvalid,
    ]);
  });

  it("does not count a case that matched no target as the valid case", async () => {
    expect(await problemsFor({ "valid/unmatched": matchesNothing, "invalid/bad": fails })).toEqual([noValid]);
  });

  it("accepts a case that matched no target beside a passing valid case", async () => {
    expect(
      await problemsFor({ "valid/ok": passes, "valid/unmatched": matchesNothing, "invalid/bad": fails }),
    ).toEqual([]);
  });

  it("reports a missing directory", async () => {
    expect(await problemsFor({ "valid/ok": passes })).toEqual([noInvalid]);
  });

  it("does not count a case the harness could not run", async () => {
    const noPattern = { options: {}, expected: {} };
    expect(await problemsFor({ "valid/broken": noPattern }, false)).toEqual([noValid, noInvalid]);
  });
});

describe("fixture-first meta-test", () => {
  for (const rule of builtinRules) {
    it(`${rule.type} ships >=1 valid and >=1 invalid fixture case`, async () => {
      const dir = fixturesDirFor(rule.type);
      expect(existsSync(dir), `missing fixtures directory: ${dir}`).toBe(true);
      expect(await fixtureKindProblems(rule as RuleDescriptor<unknown>, dir), `fixture cases under ${dir}`).toEqual([]);
    });
  }
});

for (const rule of builtinRules) {
  const cases = await listFixtureCases(fixturesDirFor(rule.type));
  const all = [
    ...cases.valid.map((dir) => ({ dir, kind: "valid" })),
    ...cases.invalid.map((dir) => ({ dir, kind: "invalid" })),
  ];
  describe(`${rule.type} fixtures`, () => {
    for (const c of all) {
      it(`${c.kind}/${path.basename(c.dir)}`, async () => {
        const result = await runFixtureCase(rule as RuleDescriptor<unknown>, c.dir);
        expect(
          result.problems,
          `fixture case ${c.dir} failed:\n${result.problems.map((p) => `  - ${p}`).join("\n")}`,
        ).toEqual([]);
      });
    }
  });
}
