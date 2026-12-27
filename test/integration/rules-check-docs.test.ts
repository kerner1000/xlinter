import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function packageCopy(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-check-docs-")));
  dirs.push(dir);
  for (const entry of ["dist", "docs", "package.json"]) {
    await cp(path.join(packageRoot, entry), path.join(dir, entry), { recursive: true });
  }
  await symlink(path.join(packageRoot, "node_modules"), path.join(dir, "node_modules"), "junction");
  return dir;
}

function runCheckDocs(
  root: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(root, "dist/cli/main.js"), "rules", "--check-docs"],
      { cwd: root, timeout: 20_000 },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr }),
    );
  });
}

describe("rules --check-docs contract", () => {
  it("exits 0 with empty stderr when every built-in rule page meets all requirements", async () => {
    const root = await packageCopy();
    const { code, stderr } = await runCheckDocs(root);
    expect(code).toBe(0);
    expect(stderr).toBe("");
  });

  it("exits 1 and reports the exact diagnostic when ruleId frontmatter is missing", async () => {
    const root = await packageCopy();
    const page = path.join(root, "docs/rules/text.md");
    const original = await readFile(page, "utf8");
    await writeFile(page, original.replace("ruleId: text", "ruleId: wrong-id"));

    const { code, stderr } = await runCheckDocs(root);
    expect(code).toBe(1);
    expect(stderr).toBe(`docs check: text: frontmatter must carry "ruleId: text" (${page})\n`);
  });

  it("exits 1 and reports the exact diagnostic when the Options heading is missing", async () => {
    const root = await packageCopy();
    const page = path.join(root, "docs/rules/text.md");
    const original = await readFile(page, "utf8");
    await writeFile(page, original.replace(/^## Options$/m, "## Options extra"));

    const { code, stderr } = await runCheckDocs(root);
    expect(code).toBe(1);
    expect(stderr).toBe(`docs check: text: missing '## Options' section (${page})\n`);
  });

  it("reports both diagnostics when ruleId frontmatter and Options heading are both missing", async () => {
    const root = await packageCopy();
    const page = path.join(root, "docs/rules/text.md");
    const original = await readFile(page, "utf8");
    await writeFile(
      page,
      original
        .replace("ruleId: text", "ruleId: wrong-id")
        .replace(/^## Options$/m, "## Parameters"),
    );

    const { code, stderr } = await runCheckDocs(root);
    expect(code).toBe(1);
    expect(stderr).toBe(
      `docs check: text: frontmatter must carry "ruleId: text" (${page})\n` +
        `docs check: text: missing '## Options' section (${page})\n`,
    );
  });
});
