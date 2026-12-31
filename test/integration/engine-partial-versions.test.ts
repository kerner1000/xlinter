import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { engineVersion } from "../../src/index.js";

/** Lint and validate-config read a partial `engine` version as a range (docs/config-and-cli.md). */

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const version = engineVersion();
const major = version.split(".")[0] ?? "";
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function project(range: string): Promise<{ dir: string; file: string }> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-engine-partial-cli-")));
  dirs.push(dir);
  const file = path.join(dir, ".xlinter.yaml");
  await writeFile(file, `version: 1\ndiscovery: walk\nengine: ${JSON.stringify(range)}\n`);
  return { dir, file };
}

function run(cwd: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  return { status, stdout, stderr };
}

describe.each([
  { command: "lint", args: [] as string[] },
  { command: "validate-config", args: ["validate-config"] },
])("$command with a partial engine version", ({ args }) => {
  it("loads a config whose major-only version covers this release", async () => {
    const { dir } = await project(major);
    expect(run(dir, ...args)).toMatchObject({ status: 0, stderr: "" });
    const json = run(dir, ...args, "--format", "json");
    expect(json).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).not.toHaveProperty("configErrors");
  });

  it("rejects a config that requires a later major", async () => {
    const range = `>${major}`;
    const { dir, file } = await project(range);
    const message = `config requires engine "${range}" but this xlinter is ${version}`;
    expect(run(dir, ...args)).toEqual({ status: 2, stdout: "", stderr: `config error: ${message} (${file})\n` });
    const json = run(dir, ...args, "--format", "json");
    expect(json).toMatchObject({ status: 2, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message, file }] });
  });
});
