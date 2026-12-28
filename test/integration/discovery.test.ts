import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { lintProject, resolveConfigForCwd } from "../../src/engine/engine.js";
import { resolveTargets } from "../../src/engine/targets.js";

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

async function configError(
  dir: string, mode: string, args: string[], extraEnv?: NodeJS.ProcessEnv, source = mode,
) {
  const result: unknown = await runCli(dir, mode, args, extraEnv).catch((error: unknown) => error);
  expect(result).toMatchObject({ code: 2 });
  const { stdout, stderr } = result as { stdout: string; stderr: string };
  const file = path.join(await realpath(dir), `${source}.yaml`);
  if (args.includes("json")) {
    expect(stderr).toBe("");
    const output = JSON.parse(stdout);
    expect(output).toEqual({ schemaVersion: 1, configErrors: [{ file, message: expect.any(String) }] });
    return output.configErrors[0].message as string;
  }
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^config error: /);
  expect(stderr).toContain(`(${file})`);
  return stderr;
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
  await writeFile(path.join(repo, "base.yaml"), "version: 1\ndiscovery: tracked\n");
  await writeFile(path.join(repo, "top.yaml"), "version: 1\nextends: [./base.yaml]\n");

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
    await writeConfig(broken, mode);
  }
});

afterAll(async () => {
  for (const dir of [repo, outside, broken, ...extraDirs]) {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function targetRepo() {
  const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-targets-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await execFileAsync("git", ["init", "--quiet"], { cwd, env });
  return cwd;
}

for (const discovery of ["walk", "tracked"]) {
  it.each(["a.md", "z.md"])(`${discovery} keeps the file and its symlink to %s`, async (file) => {
    const cwd = await targetRepo();
    const link = "link.md";
    await writeFile(path.join(cwd, file), "content\n");
    await symlink(file, path.join(cwd, link));
    await execFileAsync("git", ["add", "--", file, link], { cwd, env });
    const check = (name: string) => ({
      type: "text", targets: { include: [name] }, require: ["missing"],
    });
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1, discovery, ignore: [".xlinter.yaml"],
      rules: { file: check(file), link: check(link) },
    }));

    const { targets } = await resolveTargets(await resolveConfigForCwd({ cwd }));
    expect.soft(targets.map((t) => t.relPath)).toEqual([file, link].sort());
    expect.soft(targets.find((t) => t.relPath === link)?.nodeType).toBe("symlink");
    const full = await lintProject({ cwd });
    expect.soft(full.findings.map((f) => f.locator.file).sort()).toEqual([file, link].sort());
    for (const [name, ruleId] of [[file, "local/file"], [link, "local/link"]] as const) {
      const result = await lintProject({ cwd, paths: [name] });
      expect(result.failed).toBe(true);
      expect(result.findings).toMatchObject([{ ruleId, kind: "absence", locator: { file: name } }]);
    }
  });

  it(`${discovery} keeps the first root and does not traverse directory links`, async () => {
    const cwd = await targetRepo();
    await mkdir(path.join(cwd, "first", "docs"), { recursive: true });
    await mkdir(path.join(cwd, "second"));
    await writeFile(path.join(cwd, "first/docs/file.md"), "content\n");
    await symlink("first", path.join(cwd, "alias"));
    await symlink("docs", path.join(cwd, "first/dir1"));
    await symlink("docs", path.join(cwd, "first/dir2"));
    await symlink("../first/docs/file.md", path.join(cwd, "second/link.md"));
    await symlink("missing", path.join(cwd, "second/dangling"));
    await execFileAsync("git", ["add", "--", "first", "alias", "second"], { cwd, env });
    for (const [order, ignore, expected] of [
      [["first", "alias", "second"], [], ["first/docs/file.md", "second/dangling"]],
      [["second", "alias", "first"], [], ["second/dangling", "second/link.md"]],
      [["first", "alias", "second"], ["docs/file.md"], ["second/dangling", "second/link.md"]],
    ] as const) {
      const roots = order.map((name) => ({ path: name }));
      await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
        version: 1, discovery, roots, ignore,
      }));
      const resolved = await resolveTargets(await resolveConfigForCwd({ cwd }));
      expect(resolved.roots).toHaveLength(2);
      const names = resolved.targets.map((t) => `${resolved.rootPaths.get(t.root.absPath)}/${t.relPath}`);
      const owner = order[0] === "first" ? "first" : "alias";
      // Filesystem order may vary. Only one of the two links should appear.
      expect(names.sort()).toEqual([expect.stringMatching(new RegExp(`^${owner}/dir[12]$`)), ...expected]);
    }
  });
}

it("tracked discovery lists an unmerged path once across index stages", async () => {
  const cwd = await targetRepo();
  await writeFile(path.join(cwd, "conflict.md"), "content\n");
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, { cwd, env, input, encoding: "utf8" });
  const oid = git(["hash-object", "-w", "conflict.md"]).trim();
  git(["update-index", "--index-info"], `100644 ${oid} 2\tconflict.md\n100644 ${oid} 3\tconflict.md\n`);
  expect(git(["ls-files"])).toBe("conflict.md\nconflict.md\n");
  await writeConfig(cwd, "tracked");
  const config = await resolveConfigForCwd({ cwd, configFile: "tracked.yaml" });
  expect((await resolveTargets(config)).targets.map((t) => t.relPath)).toEqual(["conflict.md"]);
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

it.each(["tracked", "auto"])("%s stops on a broken gitdir at the root and above it", async (mode) => {
  for (const [where, command] of [[".", "ls-files"], ["sub", "rev-parse"]] as const) {
    const dir = path.join(broken, where);
    for (const args of [["--list-targets"], ["--format", "json"]]) {
      const message = await configError(dir, mode, args, { LC_ALL: "C" });
      expect(message).toContain(await realpath(dir));
      expect(message).toContain(command);
      expect(message).toMatch(/fatal: (?:not a git repository:|gitfile does not point to a valid repository:)/);
    }
  }
});

it.each([
  ["top", "base", ".", "ls-files"],
  ["auto", "auto", packagePath, "rev-parse"],
] as const)("reports dubious ownership for %s without falling back", async (mode, source, root, command) => {
  const args = ["--list-targets", "--format", "json"];
  await expect(runCli(repo, mode, args, { GIT_TEST_ASSUME_DIFFERENT_OWNER: "0" })).resolves.toBeDefined();
  const message = await configError(repo, mode, args, {
    LC_ALL: "C", GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
  }, source);
  expect(message).toContain(path.join(await realpath(repo), root));
  expect(message).toContain(command);
  expect(message).toContain("dubious ownership");
});

it("falls back to walk in auto when git is unavailable outside a work tree", async () => {
  await expect(runCli(outside, "auto", ["--list-targets"], { PATH: "" }))
    .resolves.toMatchObject({ stdout: "untracked.md\n" });
});

it("keeps a root with a symlink loop a config error", async () => {
  const dir = await targetRepo();
  await symlink("loop", path.join(dir, "loop"));
  await writeConfig(dir, "walk", "loop");
  expect(await configError(dir, "walk", ["--list-targets"])).toContain("loop");
});

it("keeps an invalid root path a JSON config error even when stat cannot start", async () => {
  const dir = await targetRepo();
  await writeConfig(dir, "walk", "bad\0root");
  expect(await configError(dir, "walk", [])).toContain("root does not exist: bad\\u0000root");
  const json = await configError(dir, "walk", ["--list-targets", "--format", "json"]);
  expect(json).toContain("root does not exist: bad\0root");
});

it("reports a loop in a tracked file's parent instead of returning a partial listing", async () => {
  const dir = await targetRepo();
  await mkdir(path.join(dir, "docs"));
  await writeFile(path.join(dir, "docs/note.md"), "tracked");
  await execFileAsync("git", ["add", "docs"], { cwd: dir, env });
  await rename(path.join(dir, "docs"), path.join(dir, "moved"));
  await symlink("docs", path.join(dir, "docs"));
  await writeConfig(dir, "tracked");
  const message = await configError(dir, "tracked", ["--list-targets", "--format", "json"]);
  expect(message).toContain("docs/note.md");
  expect(message).toContain("ELOOP");
});

it("skips tracked files missing from the working tree", async () => {
  const dir = await targetRepo();
  await mkdir(path.join(dir, "docs"));
  for (const file of ["kept.md", "gone.md", "docs/note.md"]) {
    await writeFile(path.join(dir, file), "tracked");
  }
  await execFileAsync("git", ["add", "--", "."], { cwd: dir, env });
  await rename(path.join(dir, "docs"), path.join(dir, "moved"));
  await rename(path.join(dir, "gone.md"), path.join(dir, "docs"));
  await writeConfig(dir, "tracked");
  await expect(runCli(dir, "tracked", ["--list-targets"])).resolves.toMatchObject({ stdout: "kept.md\n" });
});

// Root can traverse mode 000. Keep the config outside the tree under test.
it.skipIf(!process.getuid?.()).each([
  { discovery: "walk", root: "tree/hidden" },
  { discovery: "walk", root: "tree/hidden/deep" },
  { discovery: "walk", root: "tree" },
  { discovery: "walk", root: "tree", ignore: ["hidden/", "!hidden/"] },
  { discovery: "walk", root: "tree", ignore: ["hidden/*.md"] },
  { discovery: "tracked", root: "tree" },
])("stops $discovery on denied access in $root with $ignore", async ({ discovery, root, ignore }) => {
  const dir = await targetRepo();
  const hidden = path.join(dir, "tree/hidden");
  await mkdir(path.join(hidden, "deep"), { recursive: true });
  await writeFile(path.join(hidden, "note.md"), "hidden");
  await writeFile(path.join(dir, "tree/ok.md"), "visible");
  await execFileAsync("git", ["add", "--", "tree"], { cwd: dir, env });
  await writeFile(path.join(dir, "check.yaml"), JSON.stringify({
    version: 1, discovery, roots: [{ path: root }], ignore,
  }));
  await chmod(hidden, 0);
  try {
    for (const args of [[], ["--list-targets", "--format", "json"]]) {
      const message = await configError(dir, "check", args);
      expect(message).toContain("tree/hidden");
      expect(message).toMatch(/EACCES|EPERM/);
    }
  } finally {
    await chmod(hidden, 0o700);
  }
});

it.skipIf(!process.getuid?.()).each(["ignore", ".gitignore"])("prunes directories excluded by %s", async (source) => {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-ignore-"));
  extraDirs.push(dir);
  const hidden = path.join(dir, "hidden");
  await mkdir(hidden);
  await writeFile(path.join(dir, "ok.md"), "visible");
  const ignore = ["check.yaml", ".gitignore"];
  if (source === "ignore") ignore.push("hidden/");
  else await writeFile(path.join(dir, ".gitignore"), "hidden/\n");
  await writeFile(path.join(dir, "check.yaml"), JSON.stringify({ version: 1, ignore }));
  await chmod(hidden, 0);
  try {
    await expect(runCli(dir, "check", ["--list-targets"])).resolves.toMatchObject({ stdout: "ok.md\n" });
    await expect(runCli(dir, "check", ["--format", "json"])).resolves.toMatchObject({ stderr: "" });
  } finally {
    await chmod(hidden, 0o700);
  }
});

it.each([
  ["walk", "node:fs/promises", "readdir", "async"],
  ["auto", "node:child_process", "execFile", ""],
])("keeps an unexpected %s failure internal", async (mode, module, method, prefix) => {
  const preload = `
    import api from "${module}";
    import { syncBuiltinESMExports } from "node:module";
    api.${method} = ${prefix} () => { throw new TypeError("discovery bug"); };
    syncBuiltinESMExports();
  `;
  await expect(execFileAsync(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(preload)}`, cliPath,
    "--config", `${mode}.yaml`, "--list-targets", "--format", "json",
  ], { cwd: repo, env })).rejects.toMatchObject({
    code: 3, stdout: "", stderr: expect.stringContaining("internal error: TypeError: discovery bug"),
  });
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
