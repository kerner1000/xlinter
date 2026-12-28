import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const run = promisify(execFile);
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function checkCycle(files: Record<string, string>, entry: string, chain: string) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-extends-cycle-")));
  dirs.push(cwd);
  for (const [file, parent] of Object.entries(files)) {
    const config = path.join(cwd, file);
    await mkdir(path.dirname(config), { recursive: true });
    await writeFile(config, `version: 1\nextends: [${parent}]\n`);
  }

  const file = path.join(cwd, entry);
  const message = `extends cycle: ${chain}`;
  const args = [cli, "validate-config", entry];
  await expect(run(process.execPath, args, { cwd })).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: `config error: ${message} (${file})\n`,
  });
  await expect(run(process.execPath, [...args, "--format", "json"], { cwd })).rejects.toMatchObject({
    code: 2,
    stdout: JSON.stringify({ schemaVersion: 1, configErrors: [{ message, file }] }, null, 2) + "\n",
    stderr: "",
  });
}

describe("extends cycle diagnostics", () => {
  it("distinguishes presets with the same basename relative to the entry directory", async () => {
    const other = path.join("..", "b", "xlinter.yaml");
    await checkCycle(
      { "a/xlinter.yaml": "../b/xlinter.yaml", "b/xlinter.yaml": "../a/xlinter.yaml" },
      "a/xlinter.yaml",
      `xlinter.yaml -> ${other} -> xlinter.yaml`,
    );
  });

  it("keeps the short form for distinct basenames", async () => {
    await checkCycle(
      { "a.yaml": "./b.yaml", "b.yaml": "./a.yaml" },
      "a.yaml",
      "a.yaml -> b.yaml -> a.yaml",
    );
  });

  it("keeps the short form when a file extends itself", async () => {
    await checkCycle({ "a.yaml": "./a.yaml" }, "a.yaml", "a.yaml -> a.yaml");
  });
});
