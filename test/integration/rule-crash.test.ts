import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRule, lintProject, type RunResult } from "../../src/index.js";
import { runFixtureCase, runRuleOnDir } from "../../src/testing/harness.js";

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
        async check(ctx) { ${check} },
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

function runCli(cwd: string, ...args: string[]) {
  return new Promise<{
    code: number | string | null | undefined; stdout: string; stderr: string;
  }>((resolve) => {
    execFile(process.execPath, [cliPath, ...args], { cwd, timeout: 20_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });
}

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
    const { code, stdout, stderr } = await runCli(cwd, "--format", "json");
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

describe("a rule that passes malformed input to report or note", () => {
  const at = 'locator: { file: "a.md" }';
  const noFile = "ctx.report: locator.file must be a string, got undefined";
  const malformed: [name: string, check: string, message: string][] = [
    ["a report without a locator", 'ctx.report({ kind: "mismatch", message: "m" });', noFile],
    ["an absence without a locator", 'ctx.report({ kind: "absence", message: "m" });', noFile],
    ["an empty locator", 'ctx.report({ kind: "mismatch", message: "m", locator: {} });', noFile],
    ["an empty locator on a warning", 'ctx.report({ kind: "mismatch", severity: "warn", message: "m", locator: {} });', noFile],
    ["a path as the locator", 'ctx.report({ kind: "mismatch", message: "m", locator: "a.md" });', noFile],
    ["a target as the locator", 'ctx.report({ kind: "mismatch", message: "m", locator: ctx.targets[0] });', noFile],
    ["a file that is not a string", 'ctx.report({ kind: "mismatch", message: "m", locator: { file: 5 } });', "ctx.report: locator.file must be a string, got number"],
    ["a note with an empty locator", 'ctx.note("n", {});', "ctx.note: locator.file must be a string, got undefined"],
    ["a note with a file that is not a string", 'ctx.note("n", { file: 5 });', "ctx.note: locator.file must be a string, got number"],
    ["a note without a message", "ctx.note();", "ctx.note: message is missing"],
    ["an unknown severity", `ctx.report({ kind: "mismatch", severity: "critical", message: "m", ${at} });`, 'ctx.report: severity must be one of "error", "warn", "note", got "critical"'],
    ["an unknown kind", `ctx.report({ kind: "nope", message: "m", ${at} });`, 'ctx.report: kind must be one of "absence", "mismatch", "forbidden", "parse-error", "unobservable", "other", got "nope"'],
    ["a report without a message", `ctx.report({ kind: "mismatch", ${at} });`, "ctx.report: message is missing"],
    ["a report without any input", "ctx.report();", noFile],
    ["a message that is not a string", `ctx.report({ kind: "absence", message: Symbol("x"), ${at} });`, "ctx.report: message must be a string, got symbol"],
    ["a note with a message that is not a string", 'ctx.note(Symbol("x"));', "ctx.note: message must be a string, got symbol"],
    ["a symbol line", `ctx.report({ kind: "other", message: "m", locator: { file: "a.md", line: Symbol("x") } });`, "ctx.report: locator.line must be a non-negative integer, got symbol"],
    ["a line without a prototype", `ctx.report({ kind: "other", message: "m", locator: { file: "a.md", line: Object.create(null) } });`, "ctx.report: locator.line must be a non-negative integer, got object"],
    ["a BigInt line", `ctx.report({ kind: "other", message: "m", locator: { file: "a.md", line: 5n } });`, "ctx.report: locator.line must be a non-negative integer, got bigint"],
    ["a negative column", `ctx.report({ kind: "other", message: "m", locator: { file: "a.md", line: 1, column: -1 } });`, "ctx.report: locator.column must be a non-negative integer, got number"],
    ["a fractional end line", `ctx.report({ kind: "other", message: "m", locator: { file: "a.md", endLine: 1.5 } });`, "ctx.report: locator.endLine must be a non-negative integer, got number"],
    ["a BigInt doc index", `ctx.report({ kind: "other", message: "m", locator: { file: "a.md", docIndex: 5n } });`, "ctx.report: locator.docIndex must be a non-negative integer, got bigint"],
    ["expected that is not a string", `ctx.report({ kind: "other", message: "m", ${at}, expected: 5n });`, "ctx.report: expected must be a string, got bigint"],
    ["found that is not a string", `ctx.report({ kind: "other", message: "m", ${at}, found: 5n });`, "ctx.report: found must be a string, got bigint"],
    ["a BigInt fix", `ctx.report({ kind: "other", message: "m", ${at}, fix: 5n });`, "ctx.report: fix must be JSON-serializable"],
    ["a cyclic fix", `const o = {}; o.self = o; ctx.report({ kind: "other", message: "m", ${at}, fix: o });`, "ctx.report: fix must be JSON-serializable"],
  ];

  it.each(malformed)("exits 1 in every run form for %s", async (_name, check, message) => {
    const cwd = await project(check);
    const [human, json, narrowed] = await Promise.all([
      runCli(cwd), runCli(cwd, "--format", "json"), runCli(cwd, "--format", "json", "."),
    ]);
    expect([human, json, narrowed].map(({ code, stderr }) => ({ code, stderr }))).toEqual(
      Array(3).fill({ code: 1, stderr: "" }),
    );
    expect(human.stdout).toContain(`rule implementation crashed: ${message}`);
    for (const { stdout } of [json, narrowed]) {
      const result = JSON.parse(stdout) as RunResult;
      expect(result.findings).toEqual(crashFinding(message));
      expect(result.notes).toHaveLength(1);
      expect(result.notes[0]?.message).toContain(`internal error in local/probe: TypeError: ${message}\n`);
    }
  });

  it.each(malformed)("skips a fail-open rule for %s", async (_name, check, message) => {
    const result = await lintProject({ cwd: await project(check, "skipped") });
    expect(result.instances).toMatchObject([
      { outcome: "skipped", reason: `rule crashed: ${message}` },
    ]);
    expect(result.findings).toEqual([]);
    expect(result.failed).toBe(false);
  });

  it("is a crash even if the rule catches the error", async () => {
    const result = await lintProject({ cwd: await project("try { ctx.report({}); } catch {}") });
    expect(result.findings).toEqual(crashFinding(noFile));
  });

  it("is a crash when a rule catches a malformed ctx.note call alone", async () => {
    const result = await lintProject({ cwd: await project("try { ctx.note(); } catch {}") });
    expect(result.findings).toEqual(crashFinding("ctx.note: message is missing"));
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]?.message).toContain(
      "internal error in local/probe: TypeError: ctx.note: message is missing\n",
    );
  });

  it("reports the first of two calls that the rule catches", async () => {
    const check = "try { ctx.report({}); } catch {} try { ctx.note(); } catch {}";
    const result = await lintProject({ cwd: await project(check) });
    expect(result.findings).toEqual(crashFinding(noFile));
  });

  it("handles another exception that escapes after a caught one as usual", async () => {
    const check = 'try { ctx.report({}); } catch {} throw new Error("later");';
    const result = await lintProject({ cwd: await project(check) });
    expect(result.findings).toEqual(crashFinding("later"));
  });

  it("keeps what the rule reported before", async () => {
    const check = `
      ctx.note("first");
      ctx.report({ kind: "mismatch", message: "kept", ${at} });
      ctx.report({ kind: "mismatch", message: "malformed" });`;
    const result = await lintProject({ cwd: await project(check) });
    expect(result.findings.map((f) => f.message)).toEqual([
      `rule implementation crashed: ${noFile}`, "kept",
    ]);
    expect(result.notes[0]).toEqual({ message: "first", ruleId: "local/probe" });
    const skipped = await lintProject({ cwd: await project(check, "skipped") });
    expect(skipped.findings.map((f) => f.message)).toEqual(["kept"]);
  });

  it("accepts a note without a locator and a report without a severity", async () => {
    const check = `
      ctx.note("a"); ctx.note("b", undefined); ctx.note("c", null); ctx.note("d", { file: "a.md" });
      ctx.report({ kind: "mismatch", message: "", ${at} });
      ctx.report({ kind: "other", severity: null, message: "m", ${at} });`;
    const result = await lintProject({ cwd: await project(check) });
    expect(result.notes).toEqual([
      ...["a", "b", "c"].map((message) => ({ message, ruleId: "local/probe" })),
      { message: "d", ruleId: "local/probe", locator: { file: "a.md" } },
    ]);
    expect(result.findings).toMatchObject([
      { kind: "mismatch", severity: "error", message: "" },
      { kind: "other", severity: "error", message: "m" },
    ]);
  });

  it("is a crash in the testing helpers too", async () => {
    const dir = await tempDir({
      "case.yaml": JSON.stringify({
        expected: { outcome: "error", findings: [{ file: ".", kind: "unobservable" }] },
      }),
    });
    const rule = defineRule({
      type: "probe",
      meta: {
        summary: "Report nothing usable", docs: "https://example.com/probe", defaultSeverity: "error",
        remediation: "Fix the probe.", optionsSchema: z.unknown(),
      },
      check(ctx) { (ctx as unknown as { report: (input: object) => void }).report({}); },
    });
    expect((await runFixtureCase(rule, dir)).problems).toEqual([
      expect.stringContaining(`internal error in fixture/probe: TypeError: ${noFile}`),
    ]);
    expect((await runRuleOnDir(rule, dir, {})).findings).toMatchObject([
      { kind: "unobservable", message: `rule implementation crashed: ${noFile}`, locator: { file: "." } },
    ]);
  });
});

describe("a DocParseError without a file", () => {
  it("is a parse error at the root in every run form", async () => {
    const index = JSON.stringify(new URL("../../dist/index.js", import.meta.url).href);
    const cwd = await project(`
      const { DocParseError } = await import(${index});
      throw new DocParseError("bad content");`);
    const [human, json, narrowed] = await Promise.all([
      runCli(cwd), runCli(cwd, "--format", "json"), runCli(cwd, "--format", "json", "."),
    ]);
    expect([human.code, json.code, narrowed.code]).toEqual([1, 1, 1]);
    for (const { stdout } of [json, narrowed]) {
      expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
        { kind: "parse-error", message: "cannot parse target: bad content", locator: { file: "." } },
      ]);
    }
  });
});
