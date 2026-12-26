import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRule, lintProject, type RunResult } from "../../src/index.js";
import { runFixtureCase } from "../../src/testing/harness.js";

/**
 * A rule can throw any value, not only an Error. The crash handler describes what was thrown
 * without failing itself, so the run goes on and reports the crash under the rule's onUnobservable
 * policy. A value that fails the `instanceof` checks ahead of the crash handler, such as a revoked
 * Proxy, still ends the run and is not covered here.
 */

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir(files: Record<string, string>): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-rule-crash-")));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content);
  return dir;
}

/** A project whose one instance, `local/probe`, is a plugin rule with `check` as its body. */
function project(check: string, onUnobservable: "error" | "skipped" = "error"): Promise<string> {
  return tempDir({
    ".xlinter.yaml": JSON.stringify({
      version: 1, discovery: "walk", ignore: [".xlinter.yaml", "pack.mjs"],
      plugins: ["./pack.mjs"], rules: { probe: { type: "./pack.mjs:probe" } },
    }),
    "pack.mjs": `
      export const rules = [{
        type: "probe",
        meta: {
          summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r",
          onUnobservable: "${onUnobservable}",
          optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        },
        async check() { ${check} },
      }];`,
    "a.md": "# A\n",
  });
}

/** The crash note: its exact detail, or a pattern for the whole message. */
const note = (detail: string | RegExp) => [{
  ruleId: "local/probe",
  message: typeof detail === "string"
    ? `internal error in local/probe: ${detail}`
    : expect.stringMatching(detail),
}];
const crashFinding = (message: string) => [{
  ruleId: "local/probe", ruleType: "./pack.mjs:probe", severity: "error", kind: "unobservable",
  message: `rule implementation crashed: ${message}`, locator: { file: "." },
  remediation: "This is a bug in the rule implementation — report it upstream.",
}];

const UNPRINTABLE = "<unprintable thrown value>";

describe("a rule that throws a value that is not an Error", () => {
  const no = "throw new Error('no');";
  const thrown: [name: string, check: string, detail: string, message: string][] = [
    ["null", "throw null;", "null", "undefined"],
    ["undefined", "throw undefined;", "undefined", "undefined"],
    ["a rejection without a reason", "await Promise.reject();", "undefined", "undefined"],
    ["an object without a prototype", "throw Object.create(null);", UNPRINTABLE, "undefined"],
    ["an object whose toString throws", `throw { toString() { ${no} } };`, UNPRINTABLE, "undefined"],
    ["an object whose stack throws", `throw { get stack() { ${no} } };`, UNPRINTABLE, "undefined"],
    ["an object whose message throws", `throw { get message() { ${no} } };`, "[object Object]", UNPRINTABLE],
    ["a message that cannot be printed", `throw { message: { toString() { ${no} } } };`, "[object Object]", UNPRINTABLE],
    ["a symbol as the message", 'throw { message: Symbol("m") };', "[object Object]", "Symbol(m)"],
    ["a symbol as the stack", 'throw { stack: Symbol("s") };', "Symbol(s)", "undefined"],
    ["an error with a symbol as its message", 'throw Object.assign(new Error("x"), { message: Symbol("m") });', UNPRINTABLE, "Symbol(m)"],
  ];

  it.each(thrown)("reports %s as a crash of the rule", async (_name, check, detail, message) => {
    const result = await lintProject({ cwd: await project(check) });
    expect(result.findings).toEqual(crashFinding(message));
    expect(result.notes).toEqual(note(detail));
    expect(result.failed).toBe(true);
  });

  it.each(thrown)("skips a fail-open rule that throws %s", async (_name, check, detail, message) => {
    const result = await lintProject({ cwd: await project(check, "skipped") });
    expect(result.instances).toMatchObject([
      { outcome: "skipped", reason: `rule crashed: ${message}` },
    ]);
    expect(result.findings).toEqual([]);
    expect(result.notes).toEqual(note(detail));
    expect(result.failed).toBe(false);
  });

  it("reports the crash in a run narrowed to a path", async () => {
    const result = await lintProject({ cwd: await project("throw null;"), paths: ["a.md"] });
    expect(result.findings).toEqual(crashFinding("undefined"));
  });

  it("fails a fixture case, even one that expects the crash finding", async () => {
    const dir = await tempDir({
      "case.yaml": JSON.stringify({
        expected: { outcome: "error", findings: [{ file: ".", kind: "unobservable" }] },
      }),
    });
    const rule = defineRule({
      type: "probe",
      meta: {
        summary: "Throw a value", docs: "https://example.com/probe", defaultSeverity: "error",
        remediation: "Fix the probe.", optionsSchema: z.unknown(),
      },
      check() { throw null; },
    });
    expect((await runFixtureCase(rule, dir)).problems).toEqual([
      "internal error in fixture/probe: null",
    ]);
  });

  it("exits 1 from the built CLI with the result on stdout", async () => {
    const cwd = await project("throw null;");
    const { code, stdout, stderr } = await new Promise<{
      code: number | string | null | undefined; stdout: string; stderr: string;
    }>((resolve) => {
      execFile(
        process.execPath, [cliPath, "--format", "json"], { cwd, timeout: 20_000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
      );
    });
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    expect((JSON.parse(stdout) as RunResult).findings).toEqual(crashFinding("undefined"));
  });
});

describe("a crash that was already reported", () => {
  it.each<[string, string | RegExp, string]>([
    ['throw "boom";', "boom", "undefined"],
    ["throw 5;", "5", "undefined"],
    ['throw { message: "m" };', "[object Object]", "m"],
    ['throw new Error("boom");', /^internal error in local\/probe: Error: boom\n\s+at /, "boom"],
  ])("keeps its wording for %s", async (check, detail, message) => {
    const result = await lintProject({ cwd: await project(check) });
    expect(result.findings).toEqual(crashFinding(message));
    expect(result.notes).toEqual(note(detail));
    const skipped = await lintProject({ cwd: await project(check, "skipped") });
    expect(skipped.instances).toMatchObject([
      { outcome: "skipped", reason: `rule crashed: ${message}` },
    ]);
  });
});
