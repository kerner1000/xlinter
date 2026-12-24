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
let outside: string;
let broken: string;
const extraDirs: string[] = [];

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

function runCli(dir: string, mode: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
  return execFileAsync(process.execPath, [cliPath, "--config", `${mode}.yaml`, ...args], {
    cwd: dir, env: extraEnv ? { ...env, ...extraEnv } : env, timeout: 20_000,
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

  outside = await mkdtemp(path.join(tmpdir(), "xlinter-discovery-outside-"));
  await writeFile(path.join(outside, "untracked.md"), "# Fixture\n");
  for (const mode of ["tracked", "auto"] as const) {
    await writeConfig(outside, mode);
  }

  broken = await mkdtemp(path.join(tmpdir(), "xlinter-discovery-broken-"));
  await writeFile(path.join(broken, ".git"), "gitdir: ./missing-gitdir\n");
  const brokenSub = path.join(broken, "sub");
  await mkdir(brokenSub, { recursive: true });
  await writeFile(path.join(brokenSub, "note.md"), "# Fixture\n");
  for (const mode of ["tracked", "auto"] as const) {
    await writeConfig(brokenSub, mode);
  }
});

afterAll(async () => {
  for (const dir of [repo, outside, broken, ...extraDirs]) {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const packageTrackedFile = `${packagePath}/${trackedFile}`;

it.each(["tracked", "auto"])("%s discovery scopes a declared subdirectory root", async (mode) => {
  await expect(runCli(repo, mode, ["--list-targets"])).resolves.toMatchObject({
    stdout: `${packageTrackedFile}\n`,
  });
});

it.each(["tracked", "auto"])("%s discovery uses the package config directory as the default root", async (mode) => {
  await expect(runCli(path.join(repo, packagePath), mode, ["--list-targets"]))
    .resolves.toMatchObject({ stdout: `${trackedFile}\n` });
});

it.each(["tracked", "auto"])("%s discovery succeeds for a subdirectory without indexed files", async (mode) => {
  await expect(runCli(path.join(repo, emptyPath), mode, ["--list-targets"]))
    .resolves.toMatchObject({ stdout: "" });
});

it("keeps walking the filesystem when walk is explicit", async () => {
  await expect(runCli(repo, "walk", ["--list-targets"]))
    .resolves.toMatchObject({ stdout: `${packageTrackedFile}\n${packagePath}/untracked.md\n` });
});

it("reports tracked findings relative to the configured subdirectory", async () => {
  const result: unknown = await runCli(repo, "tracked", ["--format", "json"]).catch((error: unknown) => error);
  expect(result).toMatchObject({ code: 1, stdout: expect.any(String) });
  const { stdout } = result as { stdout: string };
  expect(JSON.parse(stdout)).toMatchObject({
    findings: [{ root: packagePath, locator: { file: trackedFile } }],
  });
});

it.each(["tracked", "auto"])("%s discovery ignores relative and absolute GIT_DIR overrides for subdirectories", async (mode) => {
  await expect(
    runCli(repo, mode, ["--list-targets"], { GIT_DIR: ".git", GIT_INDEX_FILE: ".git/index" }),
  ).resolves.toMatchObject({ stdout: `${packageTrackedFile}\n` });
  await expect(
    runCli(repo, mode, ["--list-targets"], { GIT_DIR: path.join(repo, ".git") }),
  ).resolves.toMatchObject({ stdout: `${packageTrackedFile}\n` });
});

// Git resolves a relative GIT_INDEX_FILE from the top of the work tree, so only an absolute one
// can name another index. A missing index file reads as an empty index.
it.each(["tracked", "auto"])("%s discovery ignores GIT_INDEX_FILE and GIT_WORK_TREE overrides for subdirectories", async (mode) => {
  await expect(
    runCli(repo, mode, ["--list-targets"], { GIT_INDEX_FILE: path.join(outside, "missing-index") }),
  ).resolves.toMatchObject({ stdout: `${packageTrackedFile}\n` });
  await expect(
    runCli(repo, mode, ["--list-targets"], { GIT_WORK_TREE: outside }),
  ).resolves.toMatchObject({ stdout: `${packageTrackedFile}\n` });
});

it("ignores GIT_DIR overrides for non-git roots in auto and tracked", async () => {
  const gitDirEnv = { GIT_DIR: path.join(repo, ".git") };
  await expect(runCli(outside, "auto", ["--list-targets"], gitDirEnv))
    .resolves.toMatchObject({ stdout: "untracked.md\n" });

  const trackedResult: unknown = await runCli(outside, "tracked", ["--list-targets"], gitDirEnv)
    .catch((error: unknown) => error);
  expect(trackedResult).toMatchObject({
    code: 2,
    stderr: expect.stringContaining('discovery "tracked" requires a git repository'),
  });
});

it.each(["tracked", "auto"])("%s discovery surfaces broken gitdir errors instead of falling back", async (mode) => {
  const result: unknown = await runCli(path.join(broken, "sub"), mode, ["--list-targets"])
    .catch((error: unknown) => error);
  expect(result).toMatchObject({
    code: 3,
    stderr: expect.stringMatching(
      /rev-parse --is-inside-work-tree[\s\S]*fatal: (?:not a git repository:|gitfile does not point to a valid repository:)/,
    ),
  });
});

it("falls back to walk in auto when git is unavailable outside a work tree", async () => {
  await expect(runCli(outside, "auto", ["--list-targets"], { PATH: "" }))
    .resolves.toMatchObject({ stdout: "untracked.md\n" });
});

// `outside` fails while looking for a work tree. `top` has its own `.git`, so it fails while
// listing files, in auto as well.
it.each([
  { where: "outside", mode: "tracked" },
  { where: "top", mode: "tracked" },
  { where: "top", mode: "auto" },
] as const)("reports a git that cannot be started as a config error: $mode, $where", async ({ where, mode }) => {
  let dir = outside;
  if (where === "top") {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-discovery-top-"));
    extraDirs.push(dir);
    await mkdir(path.join(dir, ".git"));
    await writeConfig(dir, mode);
  }
  const result: unknown = await runCli(dir, mode, ["--list-targets"], { PATH: "" })
    .catch((error: unknown) => error);
  expect(result).toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(
      new RegExp(`^config error: discovery "${mode}" requires git for .*, but git could not be started: spawn git ENOENT .*${mode}[.]yaml`),
    ),
  });
});
