import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { lintProject, type RunResult } from "../../src/index.js";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function project(files: Record<string, string>, markdownlint: object = {}): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-crash-")));
  dirs.push(dir);
  const config = { version: 1, discovery: "walk", adapters: { markdownlint } };
  await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify(config));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content);
  return dir;
}

/** MD026 of the pinned markdownlint reports a column past the end of the line for this heading. */
const CRASH = "Wait for it\n...\n---\n";
const MD026 = "Value of 'range' passed to onError by 'MD026' is incorrect for 'a.md'.";

const crash = (ruleId: string, message: string) => ({
  ruleId, severity: "error", kind: "unobservable",
  message: `rule implementation crashed: ${message}`, locator: { file: "a.md" },
});
const setext = (line: number, severity = "error") => ({
  ruleId: "markdownlint/MD003", severity, kind: "mismatch", locator: { file: "a.md", line },
});

describe("a markdownlint rule that crashes", () => {
  it.each(["error", "warn", "note"])("fails the run with adapter severity %s", async (severity) => {
    const cwd = await project({ "a.md": `# Title\n\n${CRASH}`, "b.md": "#Missing space\n" }, { severity });
    const result = await lintProject({ cwd });
    expect(result.failed).toBe(true);
    expect(result.findings).toMatchObject([
      crash("markdownlint/MD026", MD026),
      setext(3, severity),
      { ruleId: "markdownlint/MD018", severity, locator: { file: "b.md", line: 1 } },
      { ruleId: "markdownlint/MD041", severity, locator: { file: "b.md", line: 1 } },
    ]);
    expect(result.findings[0]?.locator).toEqual({ file: "a.md" });
    expect(result.notes).toEqual([{
      ruleId: "markdownlint",
      message: expect.stringMatching(/^internal error in markdownlint: Error: Value of 'range' .*\n\s+at /),
      locator: { file: "a.md" },
    }]);
    expect(result.instances).toMatchObject([{ ruleId: "markdownlint", outcome: "error", targetsMatched: 2 }]);
  });

  it("fails the run even if the rule's override or onUnavailable is lenient", async () => {
    const cwd = await project(
      { "a.md": `# Title\n\n${CRASH}` },
      { onUnavailable: "skipped", rules: { MD026: "note" } },
    );
    const result = await lintProject({ cwd });
    expect(result.findings).toMatchObject([crash("markdownlint/MD026", MD026), setext(3)]);
    expect(result.failed).toBe(true);
  });

  // Upstream's own failure handling drops a crash when the rule is off at line 1.
  it.each([
    ["off at line 1 and on again later", "<!-- markdownlint-disable MD026 -->\n\n# Title\n\n<!-- markdownlint-enable MD026 -->\n\n", {}, 7],
    ["off in the config and on in the file", "# Title\n\n<!-- markdownlint-enable MD026 -->\n\n", { rules: { MD026: "off" } }, 5],
  ])("is reported if the rule is %s", async (_name, before, config, line) => {
    const cwd = await project({ "a.md": before + CRASH }, { severity: "warn", ...config });
    const result = await lintProject({ cwd });
    expect(result.findings).toMatchObject([crash("markdownlint", MD026), setext(line, "warn")]);
    expect(result.failed).toBe(true);
  });

  it("reports every rule that crashes in a file with front matter", async () => {
    const cwd = await project(
      { "a.md": `---\na: b\n---\n\n# Title\n\n${CRASH}` },
      { config: { MD025: { front_matter_title: "(" } } },
    );
    const result = await lintProject({ cwd });
    expect(result.findings).toMatchObject([
      crash("markdownlint/MD025", "Invalid regular expression: /(/i: Unterminated group"),
      crash("markdownlint/MD026", MD026),
      setext(7),
    ]);
  });

  it.each([
    ["in the adapter's rules", { rules: { MD026: "off" } }],
    ["in the upstream config", { config: { MD026: false } }],
  ])("does not run when it is off %s", async (_name, config) => {
    const result = await lintProject({ cwd: await project({ "a.md": `# Title\n\n${CRASH}` }, config) });
    expect(result.findings).toMatchObject([setext(3)]);
    expect(result.notes).toEqual([]);
  });

  // The adapter lints eight files at once.
  it("does not keep the ninth file from being linted", async () => {
    const clean = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`b${i}.md`, "# Title\n"]));
    const cwd = await project({ "a.md": `# Title\n\n${CRASH}`, ...clean, "c.md": "# Title\n\n#Missing space\n" });
    const result = await lintProject({ cwd });
    expect(result.instances).toMatchObject([{ targetsMatched: 9 }]);
    expect(result.findings).toMatchObject([
      crash("markdownlint/MD026", MD026),
      setext(3),
      { ruleId: "markdownlint/MD018", locator: { file: "c.md", line: 3 } },
    ]);
  });

  it("exits 1 from the built CLI with the result on stdout", async () => {
    const cwd = await project({ "a.md": `# Title\n\n${CRASH}` }, { severity: "warn" });
    const { code, stdout, stderr } = await new Promise<{
      code: number | string | null | undefined; stdout: string; stderr: string;
    }>((resolve) => {
      execFile(
        process.execPath, [cliPath, "--format", "json"], { cwd, timeout: 20_000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
      );
    });
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
      crash("markdownlint/MD026", MD026),
      setext(3, "warn"),
    ]);
  });
});
