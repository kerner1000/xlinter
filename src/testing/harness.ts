import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { configMapping } from "../config/mapping.js";
import { flattenIssue } from "../config/schema.js";
import type { RuleDescriptor } from "../rule/types.js";
import { XlinterConfigError, type ResolvedConfig, type ResolvedRuleEntry } from "../config/types.js";
import { realServices } from "../engine/services.js";
import { resolveTargets } from "../engine/targets.js";
import { aggregate, type RunResult } from "../engine/aggregate.js";

/**
 * Fixture-first harness, exported as `xlinter/testing` so rule packs test
 * their rules exactly like builtins.
 *
 * Layout per rule: fixtures/valid/<case>/ and fixtures/invalid/<case>/, each a
 * miniature file tree plus case.yaml:
 *
 *   options: { ... }              # rule options
 *   include: ["*.md"]             # optional instance scope (default: everything)
 *   expected:
 *     outcome: pass | error | warn | na | skipped
 *     findings:                   # invalid cases: EXACT set (over-reporting fails)
 *       - file: bad.md
 *         kind: mismatch
 *         messageIncludes: "does not match"
 */

const caseSchema = z.strictObject({
  options: configMapping(z.record(z.string(), z.unknown())).prefault({}),
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  expected: z.strictObject({
    outcome: z.enum(["pass", "error", "warn", "na", "skipped"]).default("pass"),
    findings: z
      .array(
        z.strictObject({
          file: z.string(),
          kind: z.string().optional(),
          line: z.number().optional(),
          messageIncludes: z.string().optional(),
          nodeId: z.string().optional(),
          docPath: z.string().optional(),
          embeddedIn: z.string().optional(),
        }),
      )
      .default([]),
  }),
});

export interface FixtureCaseResult {
  name: string;
  dir: string;
  problems: string[];
  result: RunResult;
}

export async function listFixtureCases(fixturesDir: string): Promise<{ valid: string[]; invalid: string[] }> {
  async function list(kind: string): Promise<string[]> {
    const dir = path.join(fixturesDir, kind);
    if (!existsSync(dir)) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  }
  return { valid: await list("valid"), invalid: await list("invalid") };
}

function parseOptions(rule: RuleDescriptor<unknown>, raw: unknown) {
  const parsed = rule.meta.optionsSchema.safeParse(raw);
  if (parsed.success) return parsed;
  const details = parsed.error.issues
    .flatMap((issue) => flattenIssue(issue))
    .map(({ message, path }) => {
      const option = path.map(String).join(".");
      return { message: `options invalid for ${rule.type}: ${option}: ${message}`, path: option };
    });
  return { success: false, details } as const;
}

/** Run one fixture case; returns human-readable problems (empty = case passes). */
export async function runFixtureCase(
  rule: RuleDescriptor<unknown>,
  caseDir: string,
): Promise<FixtureCaseResult> {
  const name = path.basename(caseDir);
  const raw = parseYaml(await readFile(path.join(caseDir, "case.yaml"), "utf8"));
  const parsed = caseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      name,
      dir: caseDir,
      problems: parsed.error.issues.map((i) => `case.yaml invalid: ${i.path.join(".")}: ${i.message}`),
      result: emptyResult(),
    };
  }
  const spec = parsed.data;

  const optionsParse = parseOptions(rule, spec.options);
  if (!optionsParse.success) {
    const problems = optionsParse.details.map((detail) => detail.message);
    return { name, dir: caseDir, problems, result: emptyResult() };
  }

  const { result, internalError } = await runCase(
    rule, caseDir, optionsParse.data, ["case.yaml"], spec.include, spec.exclude,
  );

  const problems: string[] = internalError ? [internalError.message] : [];
  const outcome = result.instances[0]?.outcome ?? "pass";
  if (outcome !== spec.expected.outcome) {
    problems.push(
      `expected outcome ${spec.expected.outcome}, got ${outcome}` +
        (result.findings.length
          ? ` — findings: ${result.findings.map((f) => `${f.locator.file}: ${f.message}`).join("; ")}`
          : ""),
    );
  }
  const { unmatchedExpected, unmatchedActual } = matchFindings(spec.expected.findings, result.findings);
  for (const exp of unmatchedExpected) {
    problems.push(`expected finding not produced: ${JSON.stringify(exp)}`);
  }
  for (const f of unmatchedActual) {
    problems.push(unexpectedFinding(f));
  }
  return { name, dir: caseDir, problems, result };
}

/**
 * Run a rule against a plain directory, treating case.yaml like any other file.
 * Pass raw options. Invalid options reject with XlinterConfigError before the rule runs.
 */
export async function runRuleOnDir(
  rule: RuleDescriptor<unknown>,
  rootDir: string,
  options: unknown,
  include?: string[],
  exclude?: string[],
): Promise<RunResult> {
  const parsed = parseOptions(rule, options);
  if (!parsed.success) throw new XlinterConfigError(parsed.details);
  return (await runCase(rule, rootDir, parsed.data, [], include, exclude)).result;
}

async function runCase(
  rule: RuleDescriptor<unknown>,
  rootDir: string,
  parsedOptions: unknown,
  ignore: string[],
  include?: string[],
  exclude?: string[],
) {
  const config: ResolvedConfig = {
    namespace: "fixture",
    roots: [{ path: ".", kind: "repo" }],
    discovery: "walk",
    ignore,
    rules: new Map(),
    notes: [],
    exemptions: [],
    adapters: {},
    plugins: [],
    rootBase: rootDir,
    file: path.join(rootDir, ".xlinter.yaml"),
  };
  const { roots, targets } = await resolveTargets(config);
  const entry: ResolvedRuleEntry = {
    id: `fixture/${rule.type.replace(/[^a-z0-9-]/g, "-")}`,
    type: rule.type,
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: config.file,
    ...(include !== undefined ? { include } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
  };
  const { runInstanceForTesting } = await import("../engine/engine.js");
  const root = roots[0];
  if (!root) throw new Error("fixture root did not resolve");
  const inv = await runInstanceForTesting(rule, entry, parsedOptions, root, targets, realServices());
  return { result: aggregate([inv], [], "error"), internalError: inv.internalError };
}

function emptyResult(): RunResult {
  return aggregate([], [], "error");
}

type ExpectedFinding = z.infer<typeof caseSchema>["expected"]["findings"][number];
type ActualFinding = RunResult["findings"][number];

function unexpectedFinding(f: ActualFinding): string {
  const { file, line, nodeId, docPath, embeddedIn } = f.locator;
  const details: string[] = [];
  if (typeof nodeId === "string") details.push(`nodeId: ${JSON.stringify(nodeId)}`);
  if (typeof docPath === "string") details.push(`docPath: ${JSON.stringify(docPath)}`);
  if (typeof embeddedIn === "string") details.push(`embeddedIn: ${JSON.stringify(embeddedIn)}`);
  const location = line ? `${file}:${line}` : file;
  const suffix = details.length ? ` (${details.join(", ")})` : "";
  return `unexpected finding: ${location} [${f.kind}] ${f.message}${suffix}`;
}

function matchesExpectedFinding(f: ActualFinding, exp: ExpectedFinding): boolean {
  return (
    f.locator.file === exp.file &&
    (exp.kind === undefined || f.kind === exp.kind) &&
    (exp.line === undefined || f.locator.line === exp.line) &&
    (exp.messageIncludes === undefined || f.message.includes(exp.messageIncludes)) &&
    (exp.nodeId === undefined || f.locator.nodeId === exp.nodeId) &&
    (exp.docPath === undefined || f.locator.docPath === exp.docPath) &&
    (exp.embeddedIn === undefined || f.locator.embeddedIn === exp.embeddedIn)
  );
}

/**
 * Maximum-cardinality 1-to-1 matching between expected matchers and actual findings
 * (Kuhn's DFS augmenting-path algorithm). Avoids order-dependent false failures when
 * a strict bijection exists, and minimizes unmatched diagnostics when none exists.
 */
function matchFindings(
  expected: readonly ExpectedFinding[],
  actual: readonly ActualFinding[],
): { unmatchedExpected: ExpectedFinding[]; unmatchedActual: ActualFinding[] } {
  const candidates: number[][] = expected.map((exp) => {
    const matches: number[] = [];
    for (let f = 0; f < actual.length; f++) {
      const finding = actual[f];
      if (finding !== undefined && matchesExpectedFinding(finding, exp)) {
        matches.push(f);
      }
    }
    return matches;
  });

  const matchedExpectedForActual = new Int32Array(actual.length).fill(-1);
  const matchedActualForExpected = new Int32Array(expected.length).fill(-1);

  function tryMatch(e: number, visited: Uint8Array): boolean {
    const edges = candidates[e];
    if (edges === undefined) return false;
    for (const f of edges) {
      if (visited[f] === 1) continue;
      visited[f] = 1;
      const prev = matchedExpectedForActual[f] ?? -1;
      if (prev === -1 || tryMatch(prev, visited)) {
        matchedExpectedForActual[f] = e;
        matchedActualForExpected[e] = f;
        return true;
      }
    }
    return false;
  }

  for (let e = 0; e < expected.length; e++) {
    const visited = new Uint8Array(actual.length);
    tryMatch(e, visited);
  }

  const unmatchedExpected: ExpectedFinding[] = [];
  for (let e = 0; e < expected.length; e++) {
    const exp = expected[e];
    if (exp !== undefined && matchedActualForExpected[e] === -1) {
      unmatchedExpected.push(exp);
    }
  }
  const unmatchedActual: ActualFinding[] = [];
  for (let f = 0; f < actual.length; f++) {
    const finding = actual[f];
    if (finding !== undefined && matchedExpectedForActual[f] === -1) {
      unmatchedActual.push(finding);
    }
  }
  return { unmatchedExpected, unmatchedActual };
}
