import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/** Promises of docs/config-and-cli.md about commands, flags and exit codes. */

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-cli-reference-")));
  dirs.push(dir);
  return dir;
}

function runCli(
  args: string[], cwd: string, root = packageRoot,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath, [path.join(root, "dist/cli/main.js"), ...args], { cwd, timeout: 20_000 },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr }),
    );
  });
}

it("rejects a --format other than human and json as a usage error", async () => {
  const dir = await tempDir();
  await writeFile(path.join(dir, ".xlinter.yaml"), "version: 1\n");
  const { code, stdout, stderr } = await runCli(["--format", "xml"], dir);
  expect({ code, stdout }).toEqual({ code: 2, stdout: "" });
  expect(stderr).toMatch(/--format "xml"/);
});

it("explains an instance with the severity its config sets", async () => {
  const dir = await tempDir();
  await writeFile(
    path.join(dir, ".xlinter.yaml"),
    "version: 1\nrules:\n  names: { type: file-name, pattern: x, severity: note }\n",
  );
  const { code, stdout } = await runCli(["explain", "local/names"], dir);
  expect(code).toBe(0);
  expect(stdout).toContain("\nseverity: note\n");
});

describe("explain instance targets and onEmpty", () => {
  it("shows explicit targets.include, targets.exclude, and onEmpty in human and JSON output", async () => {
    const dir = await tempDir();
    const cfgPath = path.join(dir, ".xlinter.yaml");
    await writeFile(
      cfgPath,
      [
        "version: 1",
        "discovery: walk",
        "rules:",
        "  names:",
        "    type: file-name",
        '    targets: { include: ["docs/**", "README.md"], exclude: ["docs/old/**"] }',
        "    onEmpty: error",
        '    pattern: "^[a-z-]+\\\\.md$"',
        "",
      ].join("\n"),
    );

    const human = await runCli(["explain", "local/names"], dir);
    expect(human).toMatchObject({ code: 0, stderr: "" });
    const header = human.stdout.split("\n---\n\n")[0];
    expect(header).toBe(
      [
        "# local/names",
        "",
        "type: file-name",
        `defined in: ${cfgPath}`,
        "severity: error",
        'targets.include: ["docs/**", "README.md"]',
        'targets.exclude: ["docs/old/**"]',
        "onEmpty: error",
        'options: {\n  "pattern": "^[a-z-]+\\\\.md$"\n}',
      ].join("\n"),
    );
    expect(human.stdout).toContain("\n---\n\n---\nruleId: file-name\n");

    const json = await runCli(["explain", "local/names", "--format", "json"], dir);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({
      schemaVersion: 1,
      id: "local/names",
      markdown: human.stdout,
    });
  });

  it("shows defaults when targets or onEmpty are omitted or only one target list is set", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, ".xlinter.yaml"),
      [
        "version: 1",
        "discovery: walk",
        "rules:",
        "  omitted:",
        "    type: file-name",
        '    pattern: "^x$"',
        "  include-only:",
        "    type: file-name",
        '    targets: { include: ["docs/**"] }',
        '    pattern: "^x$"',
        "  exclude-only:",
        "    type: file-name",
        '    targets: { exclude: ["docs/old/**"] }',
        '    pattern: "^x$"',
        "",
      ].join("\n"),
    );

    const omitted = await runCli(["explain", "local/omitted"], dir);
    expect(omitted).toMatchObject({ code: 0, stderr: "" });
    expect(omitted.stdout).toContain(
      "\ntargets.include: (all)\ntargets.exclude: (none)\nonEmpty: na\n",
    );

    const incOnly = await runCli(["explain", "local/include-only"], dir);
    expect(incOnly).toMatchObject({ code: 0, stderr: "" });
    expect(incOnly.stdout).toContain(
      '\ntargets.include: ["docs/**"]\ntargets.exclude: (none)\nonEmpty: na\n',
    );

    const excOnly = await runCli(["explain", "local/exclude-only"], dir);
    expect(excOnly).toMatchObject({ code: 0, stderr: "" });
    expect(excOnly.stdout).toContain(
      '\ntargets.include: (all)\ntargets.exclude: ["docs/old/**"]\nonEmpty: na\n',
    );
  });

  it("shows targets and onEmpty inherited, overridden, or cleared through extends", async () => {
    const dir = await tempDir();
    const sharedPath = path.join(dir, "shared.yaml");
    const entryPath = path.join(dir, ".xlinter.yaml");
    await writeFile(
      sharedPath,
      [
        "version: 1",
        "namespace: shared",
        "rules:",
        "  inherited:",
        "    type: file-name",
        '    targets: { include: ["docs/**"], exclude: ["docs/archive/**"] }',
        "    onEmpty: warn",
        '    pattern: "^[a-z-]+\\\\.md$"',
        "  merged:",
        "    type: file-name",
        '    targets: { include: ["docs/**"], exclude: ["docs/archive/**"] }',
        "    onEmpty: error",
        '    pattern: "^[a-z-]+\\\\.md$"',
        "  cleared:",
        "    type: file-name",
        '    targets: { include: ["docs/**"], exclude: ["docs/archive/**"] }',
        "    onEmpty: error",
        '    pattern: "^[a-z-]+\\\\.md$"',
        "",
      ].join("\n"),
    );
    await writeFile(
      entryPath,
      [
        "version: 1",
        "discovery: walk",
        "extends: [./shared.yaml]",
        "rules:",
        "  shared/merged:",
        "    severity: warn",
        '    targets: { exclude: ["docs/drafts/**"] }',
        "  shared/cleared:",
        "    targets: { include: [], exclude: [] }",
        "    onEmpty: na",
        "",
      ].join("\n"),
    );

    const inherited = await runCli(["explain", "shared/inherited"], dir);
    expect(inherited).toMatchObject({ code: 0, stderr: "" });
    expect(inherited.stdout).toContain(
      [
        `defined in: ${sharedPath}`,
        "severity: error",
        'targets.include: ["docs/**"]',
        'targets.exclude: ["docs/archive/**"]',
        "onEmpty: warn",
      ].join("\n"),
    );

    const merged = await runCli(["explain", "shared/merged"], dir);
    expect(merged).toMatchObject({ code: 0, stderr: "" });
    expect(merged.stdout).toContain(
      [
        `defined in: ${entryPath}`,
        "severity: warn",
        'targets.include: ["docs/**"]',
        'targets.exclude: ["docs/drafts/**"]',
        "onEmpty: error",
      ].join("\n"),
    );

    const cleared = await runCli(["explain", "shared/cleared"], dir);
    expect(cleared).toMatchObject({ code: 0, stderr: "" });
    expect(cleared.stdout).toContain(
      [
        `defined in: ${entryPath}`,
        "severity: error",
        "targets.include: (all)",
        "targets.exclude: (none)",
        "onEmpty: na",
      ].join("\n"),
    );
  });
});

describe("rules --check-docs", () => {
  /** A copy of the built package whose docs a test can damage. */
  async function packageCopy(): Promise<string> {
    const dir = await tempDir();
    for (const entry of ["dist", "docs", "package.json"]) {
      await cp(path.join(packageRoot, entry), path.join(dir, entry), { recursive: true });
    }
    await symlink(path.join(packageRoot, "node_modules"), path.join(dir, "node_modules"), "junction");
    return dir;
  }

  it("exits 1 when a built-in rule's page is missing", async () => {
    const root = await packageCopy();
    await rm(path.join(root, "docs/rules/text.md"));
    const { code, stderr } = await runCli(["rules", "--check-docs"], root, root);
    expect(code).toBe(1);
    expect(stderr).toMatch(/^docs check: text: [^\n]*missing[^\n]*\n$/);
  });

  it("exits 1 when a page lacks a required section", async () => {
    const root = await packageCopy();
    const page = path.join(root, "docs/rules/text.md");
    await writeFile(page, (await readFile(page, "utf8")).replace(/^## Remediation$/m, "## Repair"));
    const { code, stderr } = await runCli(["rules", "--check-docs"], root, root);
    expect(code).toBe(1);
    expect(stderr).toMatch(/^docs check: text: [^\n]*Remediation[^\n]*\n$/);
  });
});
