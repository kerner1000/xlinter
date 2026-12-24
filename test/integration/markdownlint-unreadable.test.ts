import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { lintProject } from "../../src/index.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "xlinter-unreadable-"));
  await writeFile(
    path.join(dir, ".xlinter.yaml"),
    JSON.stringify({ version: 1, discovery: "walk", ignore: [".xlinter.yaml"], adapters: { markdownlint: {} } }),
  );
  await writeFile(path.join(dir, "a.md"), "no heading\n");
  await writeFile(path.join(dir, "z.md"), "no heading\n");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("reports a dangling symlink on the file and still lints the other targets", async () => {
  await symlink("no-such-file.md", path.join(dir, "dangling.md"));
  const { findings, failed } = await lintProject({ cwd: dir });
  expect(failed).toBe(true);
  expect(findings.map((f) => [f.locator.file, f.ruleId])).toEqual([
    ["a.md", "markdownlint/MD041"],
    ["dangling.md", "markdownlint"],
    ["z.md", "markdownlint/MD041"],
  ]);
  expect(findings[1]).toMatchObject({
    ruleType: "markdownlint",
    severity: "error",
    kind: "parse-error",
    message: "cannot read target: ENOENT: no such file or directory",
    remediation: expect.stringContaining("exclude it with ignore"),
  });
});

it("reports every unreadable target, whatever the read error is", async () => {
  await mkdir(path.join(dir, "docs"));
  await symlink("docs", path.join(dir, "linked.md"));
  await symlink("no-such-file.md", path.join(dir, "dangling.md"));
  const { findings } = await lintProject({ cwd: dir });
  const unreadable = findings.filter((f) => f.kind === "parse-error");
  expect(unreadable.map((f) => f.locator.file)).toEqual(["dangling.md", "linked.md"]);
  expect(unreadable[1]?.message).toMatch(/^cannot read target: EISDIR/);
  expect(findings).toHaveLength(4);
});
