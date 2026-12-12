import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const packagePath = "packages/app";
const emptyPath = "packages/empty";
const trackedFile = "nested/Tracked file.md";
let repo: string;

async function writeConfig(dir: string, mode: "auto" | "tracked" | "walk", root?: string) {
  const config = {
    version: 1,
    ...(mode !== "auto" ? { discovery: mode } : {}),
    ...(root !== undefined ? { roots: [{ path: root }] } : {}),
    ignore: ["/*.yaml", "/omit.md"],
    rules: { names: { type: "file-name", pattern: "^[a-z-]+[.]md$" } },
  };
  await writeFile(path.join(dir, `${mode}.yaml`), JSON.stringify(config));
}

function runCli(dir: string, mode: string, ...args: string[]) {
  return execFileAsync(process.execPath, [cliPath, "--config", `${mode}.yaml`, ...args], {
    cwd: dir, env, timeout: 20_000,
  });
}

beforeAll(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "xlinter-discovery-"));
  const indexed = [
    "parent.md", "packages/app-other/sibling.md", `${packagePath}/${trackedFile}`, `${packagePath}/omit.md`,
  ];
  for (const file of [...indexed, `${packagePath}/untracked.md`, `${emptyPath}/untracked.md`]) {
    const abs = path.join(repo, file);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, "# Fixture\n");
  }
  await execFileAsync("git", ["init", "--quiet"], { cwd: repo, env });
  await execFileAsync("git", ["add", "--force", "--", ...indexed], { cwd: repo, env });
  for (const mode of ["tracked", "auto"] as const) {
    await writeConfig(repo, mode, packagePath);
    await writeConfig(path.join(repo, packagePath), mode);
    await writeConfig(path.join(repo, emptyPath), mode);
  }
  await writeConfig(repo, "walk", packagePath);
});

afterAll(async () => {
  if (repo) await rm(repo, { recursive: true, force: true });
});

it.each(["tracked", "auto"])("%s discovery scopes a declared subdirectory root", async (mode) => {
  await expect(runCli(repo, mode, "--list-targets")).resolves.toMatchObject({ stdout: `${trackedFile}\n` });
});

it.each(["tracked", "auto"])("%s discovery uses the package config directory as the default root", async (mode) => {
  await expect(runCli(path.join(repo, packagePath), mode, "--list-targets"))
    .resolves.toMatchObject({ stdout: `${trackedFile}\n` });
});

it.each(["tracked", "auto"])("%s discovery succeeds for a subdirectory without indexed files", async (mode) => {
  await expect(runCli(path.join(repo, emptyPath), mode, "--list-targets"))
    .resolves.toMatchObject({ stdout: "" });
});

it("keeps walking the filesystem when walk is explicit", async () => {
  await expect(runCli(repo, "walk", "--list-targets"))
    .resolves.toMatchObject({ stdout: `${trackedFile}\nuntracked.md\n` });
});

it("reports tracked findings relative to the configured subdirectory", async () => {
  const result: unknown = await runCli(repo, "tracked", "--format", "json").catch((error: unknown) => error);
  expect(result).toMatchObject({ code: 1, stdout: expect.any(String) });
  const { stdout } = result as { stdout: string };
  expect(JSON.parse(stdout)).toMatchObject({
    findings: [{ locator: { file: trackedFile } }],
  });
});
