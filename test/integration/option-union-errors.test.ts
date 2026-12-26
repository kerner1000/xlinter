import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { lintProject, XlinterConfigError, type ConfigErrorDetail } from "../../src/index.js";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const zodUrl = import.meta.resolve("zod");
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempProject(ruleConfig: Record<string, unknown>, ruleType = "probe"): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-opt-union-")));
  dirs.push(dir);
  await writeFile(
    path.join(dir, "pack.mjs"),
    `import { z } from ${JSON.stringify(zodUrl)};
const base = { summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r", onUnobservable: "error" };
export const rules = [
  { type: "probe", meta: { ...base, optionsSchema: z.strictObject({ mode: z.union([z.literal("all"), z.strictObject({ only: z.enum(["first", "last"]) })]) }) }, async check() {} },
  { type: "shared-key", meta: { ...base, optionsSchema: z.strictObject({ o: z.union([z.strictObject({ kind: z.literal("x"), n: z.number() }), z.strictObject({ kind: z.literal("y"), n: z.number() })]) }) }, async check() {} },
  { type: "root-union", meta: { ...base, optionsSchema: z.union([z.string(), z.number()]) }, async check() {} },
];`,
  );
  await writeFile(
    path.join(dir, ".xlinter.yaml"),
    JSON.stringify({
      version: 1, discovery: "walk", plugins: ["./pack.mjs"],
      rules: { probe: { type: `./pack.mjs:${ruleType}`, ...ruleConfig } },
    }),
  );
  return dir;
}

function runCliJson(args: string[], cwd: string) {
  return new Promise<{ code: number | string | null | undefined; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [cliPath, ...args, "--format", "json"], { cwd, timeout: 20_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

const msg = (type: string, detail: string) => `invalid options for "local/probe" (./pack.mjs:${type}): ${detail}`;

describe("plugin rule option union errors", () => {
  const cases: [string, Record<string, unknown>, string, { message: string; path?: string }[]][] = [
    ["names the failing key inside a union object branch", { mode: { only: "middle" } }, "probe", [
      { message: msg("probe", 'Invalid option: expected one of "first"|"last"'), path: "rules.local/probe.mode.only" },
    ]],
    ["lists expected kinds when no branch accepts the value", { mode: "none" }, "probe", [
      { message: msg("probe", 'Invalid input: expected "all" or object'), path: "rules.local/probe.mode" },
    ]],
    ["keeps an unknown key error inside the union object branch", { mode: { only: "first", extra: 1 } }, "probe", [
      { message: msg("probe", 'Unrecognized key: "extra"'), path: "rules.local/probe.mode" },
    ]],
    ["reports multiple issues from an entered union branch", { mode: { only: "middle", extra: 1 } }, "probe", [
      { message: msg("probe", 'Invalid option: expected one of "first"|"last"'), path: "rules.local/probe.mode.only" },
      { message: msg("probe", 'Unrecognized key: "extra"'), path: "rules.local/probe.mode" },
    ]],
    ["reports an error that two union branches share once", { o: { kind: "x", n: "1" } }, "shared-key", [
      { message: msg("shared-key", "Invalid input: expected number, received string"), path: "rules.local/probe.o.n" },
      { message: msg("shared-key", 'Invalid input: expected "y"'), path: "rules.local/probe.o.kind" },
    ]],
    ["omits path for a root-level union rejection", {}, "root-union", [
      { message: msg("root-union", "Invalid input: expected string or number") },
    ]],
  ];

  it.each(cases)("%s in lintProject, lint CLI, and validate-config CLI", async (_name, ruleConfig, ruleType, expected) => {
    const cwd = await tempProject(ruleConfig, ruleType);
    const file = path.join(cwd, ".xlinter.yaml");
    const expectedDetails: ConfigErrorDetail[] = expected.map((e) => ({
      message: e.message, file, ...(e.path !== undefined ? { path: e.path } : {}),
    }));

    const err: unknown = await lintProject({ cwd }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XlinterConfigError);
    expect((err as XlinterConfigError).details).toEqual(expectedDetails);

    const lintCli = await runCliJson([], cwd);
    const validateCli = await runCliJson(["validate-config"], cwd);
    expect({ code: lintCli.code, stderr: lintCli.stderr }).toEqual({ code: 2, stderr: "" });
    expect(validateCli).toEqual(lintCli);
    expect(JSON.parse(lintCli.stdout)).toEqual({ schemaVersion: 1, configErrors: expectedDetails });
  });
});
