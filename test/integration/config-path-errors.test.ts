import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const run = promisify(execFile);

async function project() {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-config-path-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

async function checkError(cwd: string, entry: string, message: string) {
  const args = [cli, "validate-config", entry];
  await expect(run(process.execPath, args, { cwd })).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: `config error: ${message}\n`,
  });
  await expect(run(process.execPath, [...args, "--format", "json"], { cwd })).rejects.toMatchObject({
    code: 2,
    stdout: JSON.stringify({ schemaVersion: 1, configErrors: [{ message }] }, null, 2) + "\n",
    stderr: "",
  });
}

it.each(["loop.yaml", "entry.yaml"])("reports a symlink loop reached from %s", async (entry) => {
  const cwd = await project();
  const loop = path.join(cwd, "loop.yaml");
  await symlink("loop.yaml", loop);
  await writeFile(path.join(cwd, "entry.yaml"), "version: 1\nextends: [./loop.yaml]\n");

  await checkError(cwd, entry, `cannot resolve config file ${loop}: ELOOP: too many symbolic links encountered`);
});

it.each(["missing.yaml", "file/child.yaml"])("keeps the missing path diagnostic for %s", async (entry) => {
  const cwd = await project();
  await writeFile(path.join(cwd, "file"), "version: 1\n");
  await checkError(cwd, entry, `config file not found: ${path.join(cwd, entry)}`);
});

it("reports a broken entry link by the path selected", async () => {
  const cwd = await project();
  await symlink("missing.yaml", path.join(cwd, ".xlinter.yaml"));
  await checkError(cwd, ".xlinter.yaml", `config file not found: ${path.join(cwd, ".xlinter.yaml")}`);
  await writeFile(path.join(cwd, ".xlinter.yml"), "version: 1\n");
  const { stdout } = await run(process.execPath, [cli, "validate-config", "--format", "json"], { cwd });
  expect(JSON.parse(stdout)).toMatchObject({ valid: true, file: path.join(cwd, ".xlinter.yml") });
});

it("resolves a working config symlink to its target", async () => {
  const cwd = await project();
  const file = path.join(cwd, "config.yaml");
  await writeFile(file, "version: 1\n");
  await symlink("config.yaml", path.join(cwd, "link.yaml"));
  const { stdout } = await run(process.execPath, [cli, "validate-config", "link.yaml", "--format", "json"], { cwd });
  expect(JSON.parse(stdout)).toMatchObject({ valid: true, file });
});
