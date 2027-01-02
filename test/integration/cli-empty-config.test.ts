import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfigForCwd } from "../../src/engine/engine.js";
import { lintProject, XlinterConfigError } from "../../src/index.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const message = "--config value is empty — pass a config file path or omit --config";
const validateMessage = "validate-config file argument is empty — pass a config file path or omit it";
const libraryMessage = "configFile option is empty — pass a config file path or omit configFile";

let dir: string;
let emptyDir: string;

beforeAll(async () => {
  const root = await realpath(tmpdir());
  dir = await mkdtemp(path.join(root, "xlinter-empty-config-"));
  await writeFile(
    path.join(dir, ".xlinter.yaml"),
    [
      "version: 1",
      "discovery: walk",
      "rules:",
      "  todo:",
      "    type: text",
      '    targets: { include: ["notes.txt"] }',
      '    forbid: ["TODO"]',
      "",
    ].join("\n"),
  );
  await writeFile(path.join(dir, "notes.txt"), "done\n");

  emptyDir = await mkdtemp(path.join(root, "xlinter-no-config-"));
  // Stop config discovery at emptyDir so an unrelated parent config cannot interfere.
  await mkdir(path.join(emptyDir, ".git"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(emptyDir, { recursive: true, force: true });
});

function runIn(cwd: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  return { status, stdout, stderr };
}

function run(...args: string[]) {
  return runIn(dir, ...args);
}

describe("an empty --config value", () => {
  const commands: string[][] = [[], ["--list-targets"], ["rules"], ["explain", "todo"], ["validate-config"]];
  const cases = commands.flatMap((command) => [[...command, "--config", ""], [...command, "--config="]]);

  it.each(cases.map((args) => [args]))("is named in the error of %j", (args) => {
    expect(run(...args)).toEqual({ status: 2, stdout: "", stderr: `config error: ${message}\n` });
    const json = run(...args, "--format", "json");
    expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 2, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message }] });
  });

  it("does not fail a command line that never reads the config", () => {
    expect(run("explain", "text", "--config", "")).toMatchObject({ status: 0, stderr: "" });
    expect(run("validate-config", ".xlinter.yaml", "--config=")).toMatchObject({ status: 0, stderr: "" });
  });

  it("is reported after a lint path that does not exist", () => {
    const missing = `lint path not found: missing.md (${path.join(dir, "missing.md")})`;
    for (const args of [["missing.md"], ["--list-targets", "missing.md"]]) {
      expect(run(...args, "--config", "")).toEqual({ status: 2, stdout: "", stderr: `config error: ${missing}\n` });
    }
  });
});

describe("other --config values", () => {
  it("keeps the message for a missing file", () => {
    const stderr = `config error: config file not found: ${path.join(dir, "nope.yaml")}\n`;
    expect(run("--config", "nope.yaml")).toEqual({ status: 2, stdout: "", stderr });
    expect(run("validate-config", "--config", "nope.yaml")).toEqual({ status: 2, stdout: "", stderr });
  });

  it("keeps the message for a directory", () => {
    const result = run("--config", ".");
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr.startsWith(`config error: cannot read config file ${dir}: `)).toBe(true);
  });

  it("discovers the config when the option is absent", () => {
    expect(run()).toMatchObject({ status: 0, stderr: "" });
    expect(run("validate-config")).toMatchObject({ status: 0, stderr: "" });
  });
});

describe("an empty validate-config file argument", () => {
  it("is named in human and json output with or without a nearby config", () => {
    for (const cwd of [dir, emptyDir]) {
      expect(runIn(cwd, "validate-config", "")).toEqual({
        status: 2,
        stdout: "",
        stderr: `config error: ${validateMessage}\n`,
      });
      const json = runIn(cwd, "validate-config", "", "--format", "json");
      expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 2, stderr: "" });
      expect(JSON.parse(json.stdout)).toEqual({
        schemaVersion: 1,
        configErrors: [{ message: validateMessage }],
      });
    }
  });

  it("takes precedence over --config", () => {
    for (const extra of [["--config", ".xlinter.yaml"], ["--config", ""]]) {
      expect(run("validate-config", "", ...extra)).toEqual({
        status: 2,
        stdout: "",
        stderr: `config error: ${validateMessage}\n`,
      });
    }
  });

  it("keeps existing messages for whitespace, missing files, and absent arguments", () => {
    expect(run("validate-config", " ")).toEqual({
      status: 2,
      stdout: "",
      stderr: `config error: config file not found: ${path.join(dir, " ")}\n`,
    });
    expect(run("validate-config", "nope.yaml")).toEqual({
      status: 2,
      stdout: "",
      stderr: `config error: config file not found: ${path.join(dir, "nope.yaml")}\n`,
    });
    expect(runIn(emptyDir, "validate-config")).toEqual({
      status: 2,
      stdout: "",
      stderr: "config error: no config file found or given\n",
    });
  });
});

describe("an empty configFile option in the library", () => {
  async function expectEmptyConfigFileError(call: () => Promise<unknown>) {
    const err = await call().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XlinterConfigError);
    expect((err as XlinterConfigError).details).toEqual([{ message: libraryMessage }]);
    expect((err as XlinterConfigError).message).not.toContain("--config");
  }

  it("rejects with XlinterConfigError naming configFile in lintProject and resolveConfigForCwd", async () => {
    await expectEmptyConfigFileError(() => lintProject({ configFile: "" }));
    await expectEmptyConfigFileError(() => resolveConfigForCwd({ configFile: "" }));
    for (const cwd of [dir, emptyDir]) {
      await expectEmptyConfigFileError(() => lintProject({ cwd, configFile: "" }));
      await expectEmptyConfigFileError(() => resolveConfigForCwd({ cwd, configFile: "" }));
    }
  });

  it("still reports a missing lint path ahead of an empty configFile", async () => {
    const err = await lintProject({ cwd: dir, configFile: "", paths: ["missing.md"] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XlinterConfigError);
    expect((err as XlinterConfigError).details).toEqual([
      { message: `lint path not found: missing.md (${path.join(dir, "missing.md")})` },
    ]);
  });

  it("keeps whitespace-only configFile as config file not found", async () => {
    const expected = [{ message: `config file not found: ${path.join(dir, " ")}` }];
    for (const call of [
      () => lintProject({ cwd: dir, configFile: " " }),
      () => resolveConfigForCwd({ cwd: dir, configFile: " " }),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(XlinterConfigError);
      expect((err as XlinterConfigError).details).toEqual(expected);
    }
  });

  it("discovers or reports missing config when configFile is omitted", async () => {
    await expect(lintProject({ cwd: dir })).resolves.toMatchObject({ failed: false });
    await expect(resolveConfigForCwd({ cwd: dir })).resolves.toMatchObject({
      file: path.join(dir, ".xlinter.yaml"),
    });
    const err = await lintProject({ cwd: emptyDir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XlinterConfigError);
    expect((err as XlinterConfigError).details).toEqual([
      { message: `no .xlinter.yaml found from ${emptyDir} upward — create one or pass --config` },
    ]);
  });
});
