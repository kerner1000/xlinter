import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { lintProject } from "../../src/index.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const longLine = `# A\n\n${"word ".repeat(20)}end\n`;
const adapter = (config: unknown) => ({ adapters: { markdownlint: { config } } });

async function project(config: unknown, files: Record<string, string>, parents: string[] = []) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-config-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const entry = { version: 1, discovery: "walk", extends: parents, ...adapter(config) };
  await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify(entry));
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(cwd, file), text);
  return cwd;
}

function run(cwd: string, command: string, code: number) {
  const { status, stderr, stdout } = spawnSync(process.execPath, [cli, command, "--format", "json"], {
    cwd, encoding: "utf8", timeout: 20_000,
  });
  expect({ status, stderr }, stdout).toEqual({ status: code, stderr: "" });
  return JSON.parse(stdout);
}

it.each([
  [".xlinter.yaml", "base.json"],
  [".xlinter.yaml", "missing.json"],
  ["preset.yaml", "base.json"],
])("rejects inline extends declared in %s for %s", async (file, parent) => {
  const inline = { extends: parent };
  const files = { "a.md": longLine, "base.json": '{"MD013":{"line_length":120}}' };
  const cwd = file === ".xlinter.yaml"
    ? await project(inline, files)
    : await project({ MD013: false }, {
      ...files, "preset.yaml": JSON.stringify({ version: 1, ...adapter(inline) }),
    }, ["./preset.yaml"]);
  for (const command of ["validate-config", "."]) {
    expect(run(cwd, command, 2).configErrors).toMatchObject([{
      file: path.join(cwd, file),
      path: "adapters.markdownlint.config.extends",
      message: expect.stringContaining("config: .markdownlint.yaml"),
    }]);
  }
});

it("skips invalid config files without markdown targets", async () => {
  const cwd = await project("rules.json", { "rules.json": "MD013: false\n" });
  expect((await lintProject({ cwd })).instances).toMatchObject([{ ruleId: "markdownlint", outcome: "na" }]);
});

it("reports the failing JSON parent only when the adapter loads it", async () => {
  const cwd = await project("child.yaml", {
    "a.md": longLine,
    "child.yaml": "extends: middle.yaml\n",
    "middle.yaml": "extends: base.json\n",
    "base.json": "MD013: false\n",
  });
  expect(run(cwd, "validate-config", 0).valid).toBe(true);
  expect(run(cwd, ".", 1).findings).toMatchObject([{
    ruleId: "markdownlint", kind: "parse-error", locator: { file: "child.yaml" },
    message: expect.stringMatching(/base\.json.*JSON.*YAML.*#/),
  }]);
});

it.each([
  '{\n// long lines are fine\n"MD013": false\n}',
  '{"MD013": false // long lines are fine\n}',
  '{"MD013": false,}',
  '{"MD013":',
  '\ufeff{"MD013": false}',
  '\u00a0',
])("reports invalid JSON for %j", async (text) => {
  const cwd = await project("rules.json", { "a.md": longLine, "rules.json": text });
  expect((await lintProject({ cwd })).findings).toMatchObject([{
    kind: "parse-error", message: expect.stringMatching(/rules\.json.*JSON.*YAML.*#/),
  }]);
});

it.each(["", " \t\r\n", "null"])("treats %j as no settings", async (text) => {
  const cwd = await project("rules.json", { "a.md": longLine, "rules.json": text });
  expect((await lintProject({ cwd })).findings).toMatchObject([{ ruleId: "markdownlint/MD013" }]);
});

it("keeps the object check for JSON", async () => {
  const cwd = await project("rules.json", { "a.md": longLine, "rules.json": "[]" });
  expect((await lintProject({ cwd })).findings).toMatchObject([{
    kind: "parse-error", message: expect.stringContaining("markdownlint config must be an object"),
  }]);
});

it("uses the last duplicate JSON key", async () => {
  const cwd = await project("rules.json", { "a.md": longLine, "rules.json": '{"MD013":true,"MD013":false}' });
  expect((await lintProject({ cwd })).findings).toEqual([]);
});

it("accepts YAML settings and comments after changing the reference to a YAML file", async () => {
  const cwd = await project(".markdownlint.yaml", {
    "a.md": longLine,
    ".markdownlint.yaml": "extends: base.yaml\n",
    "base.yaml": "MD013: false # long lines are fine\n",
  });
  expect(run(cwd, ".", 0).findings).toEqual([]);
});

it("inherits a line limit and applies child overrides across JSON and YAML", async () => {
  const cwd = await project("child.json", {
    "a.md": longLine,
    "child.json": '{"extends":"middle.yaml","MD003":false,"$schema":"https://example.com/rules.json"}',
    "middle.yaml": "extends: base.json\nMD003: { style: setext } # require underlines\n",
    "base.json": '{"MD013":{"line_length":120}}',
  });
  expect(run(cwd, ".", 0).findings).toEqual([]);
});
