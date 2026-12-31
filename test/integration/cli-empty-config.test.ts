import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const message = "--config value is empty — pass a config file path or omit --config";

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(await realpath(tmpdir()), "xlinter-empty-config-"));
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
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  return { status, stdout, stderr };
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
