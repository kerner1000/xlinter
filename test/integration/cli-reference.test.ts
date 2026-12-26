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
