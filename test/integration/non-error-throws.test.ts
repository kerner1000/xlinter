import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const UNPRINTABLE = "<unprintable thrown value>";
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cliPath, ...args], { cwd, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
    });
  });
}

async function tempProject(packSource: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-non-error-")));
  dirs.push(dir);
  await writeFile(
    path.join(dir, ".xlinter.yaml"),
    JSON.stringify({
      version: 1,
      discovery: "walk",
      ignore: [".xlinter.yaml", "pack.mjs"],
      plugins: ["./pack.mjs"],
      rules: { probe: { type: "./pack.mjs:probe" } },
    }),
  );
  await writeFile(path.join(dir, "pack.mjs"), packSource);
  return dir;
}

function safeParsePlugin(body: string): string {
  return `export const rules = [{
  type: "probe",
  meta: {
    summary: "Probe",
    docsFile: "/dev/null",
    defaultSeverity: "error",
    remediation: "Fix.",
    onUnobservable: "error",
    optionsSchema: { safeParse() { ${body} } },
  },
  check() {},
}];\n`;
}

describe("built CLI handles non-Error throws at plugin import time with exit 2", () => {
  const cases: [name: string, body: string, expectedReason: string][] = [
    ["null", "throw null;", "null"],
    ["undefined", "throw undefined;", "undefined"],
    ["string", 'throw "missing env";', "missing env"],
    ["null-prototype object", "throw Object.create(null);", UNPRINTABLE],
    ["throwing message getter", 'throw { get message() { throw new Error("no"); } };', UNPRINTABLE],
    ["symbol message", 'throw { message: Symbol("m") };', "Symbol(m)"],
  ];

  it.each(cases)("exits 2 for %s in human and JSON formats", async (_name, body, expectedReason) => {
    const cwd = await tempProject(`${body}\n`);
    const configFile = path.join(cwd, ".xlinter.yaml");
    const expectedMessage = `cannot load plugin "./pack.mjs": ${expectedReason}`;

    const human = await runCli([], cwd);
    expect(human.code).toBe(2);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe(`config error: ${expectedMessage} (${configFile})\n`);

    const json = await runCli(["--format", "json"], cwd);
    expect(json.code).toBe(2);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({
      configErrors: [{ message: expectedMessage, file: configFile }],
    });
  });
});

describe("built CLI handles non-Error rejections at top level with exit 3", () => {
  const cases: [name: string, body: string, expectedDetail: string | RegExp][] = [
    ["null", "throw null;", "null"],
    ["undefined", "throw undefined;", "undefined"],
    ["null-prototype object", "throw Object.create(null);", UNPRINTABLE],
    ["throwing stack getter", 'throw { get stack() { throw new Error("no"); } };', UNPRINTABLE],
    ["throwing toString", 'throw { toString() { throw new Error("no"); } };', UNPRINTABLE],
    ["symbol", 'throw Symbol("boom");', "Symbol(boom)"],
    ["revoked proxy", "const p = Proxy.revocable({}, {}); p.revoke(); throw p.proxy;", UNPRINTABLE],
    ["Error", 'throw new Error("boom");', /^internal error: Error: boom\n\s+at /],
  ];

  it.each(cases)("exits 3 for %s with internal error on stderr", async (_name, body, expectedDetail) => {
    const cwd = await tempProject(safeParsePlugin(body));
    const res = await runCli([], cwd);
    expect(res.code).toBe(3);
    expect(res.stdout).toBe("");
    if (typeof expectedDetail === "string") {
      expect(res.stderr).toBe(`internal error: ${expectedDetail}\n`);
    } else {
      expect(res.stderr).toMatch(expectedDetail);
    }
  });
});
