import { execFile } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getVersion as getMarkdownlintVersion } from "markdownlint";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { engineVersion, type RunResult } from "../../src/index.js";
import { builtinRules } from "../../src/rule/registry.js";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliPath = path.join(projectRoot, "dist", "cli", "main.js");
const reposDir = fileURLToPath(new URL("./repos/", import.meta.url));
const repo = (name: string): string => path.join(reposDir, name);
const fixtureDirs: string[] = [];

afterAll(async () => {
  for (const dir of fixtureDirs) await rm(dir, { recursive: true, force: true });
});

const PRESET_EMPTY = "version: 1\nnamespace: preset\n";
/** A preset layer that fails the engine gate when it is the one loaded. */
const PRESET_POISON = 'version: 1\nnamespace: preset\nengine: ">=99"\n';
/** A preset layer that contributes one rule instance when it is the one loaded. */
const PRESET_ONE_RULE = [
  "version: 1",
  "namespace: preset",
  "rules:",
  "  docs:",
  "    type: file-name",
  '    targets: { include: ["*.md"] }',
  '    pattern: "^[a-z0-9-]+[.]md$"',
  "",
].join("\n");

interface PresetFixture {
  /** The `exports` field of the `@acme/preset` package. */
  exports: Record<string, unknown>;
  /** Preset package files beside the default empty `xlinter.yaml`. */
  files?: Record<string, string>;
  /** The consumer's `extends` entry. */
  extend?: string;
  /** Temp directory prefix (a space in it exercises URL decoding). */
  prefix?: string;
}

/**
 * A consumer config at `<dir>/config/.xlinter.yaml` extending a preset package installed in
 * its own `node_modules`.
 */
async function createPresetFixture(fixture: PresetFixture): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), fixture.prefix ?? "xlinter-preset-"));
  fixtureDirs.push(dir);
  const configDir = path.join(dir, "config");
  const packageDir = path.join(configDir, "node_modules", "@acme", "preset");
  await mkdir(packageDir, { recursive: true });
  await writeFile(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name: "@acme/preset", version: "1.0.0", exports: fixture.exports }),
  );
  const files: Record<string, string> = { "xlinter.yaml": PRESET_EMPTY, ...fixture.files };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(packageDir, name), content);
  }
  await writeFile(
    path.join(configDir, ".xlinter.yaml"),
    `version: 1\nnamespace: consumer\nextends: ["${fixture.extend ?? "@acme/preset"}"]\n`,
  );
  return dir;
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Spawn the built CLI; a non-zero exit is a result, never a test crash. */
function runCli(
  args: string[],
  cwd: string,
  nodeArgs: string[] = [],
  env = process.env,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [...nodeArgs, cliPath, ...args],
      { cwd, env, timeout: 20_000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error); // spawn failure / timeout, not an exit code
          return;
        }
        resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
      },
    );
  });
}

describe("prototype config keys", () => {
  const config = `version: 1
discovery: walk
ignore: [.xlinter.yaml]
rules:
  __proto__:
    type: nodes
    targets: { include: [doc.yaml] }
    parse: yaml
    select: "$"
    assert: [{ path: "$.missing", required: true }]
`;

  it("reports the lost rule in both commands and formats", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-proto-")));
    fixtureDirs.push(dir);
    const file = path.join(dir, ".xlinter.yaml");
    await writeFile(file, config);
    await writeFile(path.join(dir, "doc.yaml"), "name: x\n");
    for (const args of [[], ["validate-config"]]) {
      const human = await runCli(args, dir);
      expect(human.code).toBe(2);
      expect(human.stderr).toContain(file);
      expect(human.stderr).toContain("rules.__proto__");
      const json = await runCli([...args, "--format", "json"], dir);
      expect(json.code).toBe(2);
      expect(JSON.parse(json.stdout)).toEqual({
        schemaVersion: 1,
        configErrors: [{ file, path: "rules.__proto__", message: expect.stringContaining("__proto__") }],
      });
    }
  });

  it("runs a qualified instance with the same final name", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-proto-"));
    fixtureDirs.push(dir);
    await writeFile(path.join(dir, ".xlinter.yaml"), config.replace("__proto__", "local/__proto__"));
    await writeFile(path.join(dir, "doc.yaml"), "name: x\n");
    const result = await runCli(["--format", "json"], dir);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).findings).toMatchObject([
      { ruleId: "local/__proto__", message: expect.stringContaining("$.missing") },
    ]);
  });

  it.each([
    ["rows: {__proto__: {v: {eq: 1}}}", "rows.__proto__"],
    ['columns: {__proto__: {path: "$.v"}}', "columns.__proto__"],
    ["rows: {ok: {__proto__: {eq: 1}}}", "rows.ok.__proto__"],
  ])("reports inherited node-table options at %s", async (options, key) => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-proto-")));
    fixtureDirs.push(dir);
    const file = path.join(dir, "base.yaml");
    await writeFile(path.join(dir, ".xlinter.yaml"), "version: 1\nextends: [./base.yaml]\n");
    await writeFile(file, `version: 1
rules:
  table:
    type: node-table
    parse: yaml
    select: "$.rows[*]"
    key: "$.id"
    ${options}
`);
    const result = await runCli(["validate-config", "--format", "json"], dir);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout).configErrors).toMatchObject([
      { file, path: `rules.local/table.${key}`, message: expect.stringContaining("__proto__") },
    ]);
  });
});

describe("relative paths from an extended xlinter config", () => {
  const markdownlintLayer = "adapters:\n  markdownlint:\n    config: ./markdownlint.yaml\n";
  const packFixture = path.join(repo("plugin-rule"), "rules/pack.js");

  async function createLocalPreset(presetConfig: string, consumerConfig = "") {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-local-preset-")));
    fixtureDirs.push(dir);
    const preset = path.join(dir, "preset");
    const consumer = path.join(dir, "consumer");
    const presetFile = path.join(preset, "base.yaml");
    await Promise.all([mkdir(preset), mkdir(consumer)]);
    await Promise.all([
      writeFile(presetFile, `version: 1\n${presetConfig}`),
      writeFile(
        path.join(consumer, ".xlinter.yaml"),
        `version: 1\ndiscovery: walk\nextends: [../preset/base.yaml]\n${consumerConfig}`,
      ),
      writeFile(path.join(consumer, "a.md"), "No heading here.\n"),
    ]);
    return { preset, consumer, presetFile };
  }

  it.each([
    { override: "severity: warn", exit: 0, findings: [] },
    { override: "config: ./markdownlint.yaml", exit: 1, findings: ["markdownlint/MD041"] },
    { override: "config: { MD041: true }", exit: 1, findings: ["markdownlint/MD041"] },
  ])("uses the right markdownlint config with consumer $override", async ({ override, exit, findings }) => {
    const { preset, consumer } = await createLocalPreset(
      markdownlintLayer,
      `adapters:\n  markdownlint:\n    ${override}\n`,
    );
    await Promise.all([
      writeFile(path.join(preset, "markdownlint.yaml"), "MD041: false\n"),
      writeFile(path.join(consumer, "markdownlint.yaml"), "MD041: true\n"),
    ]);
    const { code, stdout } = await runCli(["--format", "json"], consumer);
    expect(code).toBe(exit);
    const result = JSON.parse(stdout) as RunResult;
    expect(result.findings.map((finding) => finding.ruleId)).toEqual(findings);
  });

  it("locates a malformed inherited markdownlint config from the target root", async () => {
    const { preset, consumer } = await createLocalPreset(markdownlintLayer);
    await Promise.all([
      writeFile(path.join(preset, "markdownlint.yaml"), "- invalid\n"),
      writeFile(path.join(consumer, "markdownlint.yaml"), "MD041: false\n"),
    ]);
    const { code, stdout } = await runCli(["--format", "json"], consumer);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
      {
        ruleId: "markdownlint",
        kind: "parse-error",
        message: expect.stringContaining("markdownlint config must be an object"),
        locator: { file: "../preset/markdownlint.yaml" },
      },
    ]);
  });

  it("loads distinct relative plugins with the same specifier and preserves their type IDs", async () => {
    const { preset, consumer } = await createLocalPreset(
      "namespace: preset\nplugins: [./pack.mjs]\nrules:\n  probe:\n    type: ./pack.mjs:preset-check\n",
      "plugins: [./pack.mjs]\nrules:\n  probe:\n    type: ./pack.mjs:always-fails\n",
    );
    const pack = await readFile(packFixture, "utf8");
    await Promise.all([
      writeFile(path.join(preset, "pack.mjs"), pack.replaceAll('"always-fails"', '"preset-check"')),
      writeFile(path.join(consumer, "pack.mjs"), pack),
    ]);
    const { code, stdout } = await runCli(["--format", "json"], consumer);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
      { ruleId: "local/probe", ruleType: "./pack.mjs:always-fails", message: "plugin ran" },
      { ruleId: "preset/probe", ruleType: "./pack.mjs:preset-check", message: "plugin ran" },
    ]);
  });

  it("registers the same relative plugin once when two configs in one directory declare it", async () => {
    const { preset, consumer } = await createLocalPreset(
      "extends: [./parent.yaml]\nplugins: [./pack.mjs]\nrules:\n  probe:\n    type: ./pack.mjs:always-fails\n",
    );
    await Promise.all([
      writeFile(path.join(preset, "parent.yaml"), "version: 1\nplugins: [./pack.mjs]\n"),
      copyFile(packFixture, path.join(preset, "pack.mjs")),
    ]);
    const { code, stdout } = await runCli(["--format", "json"], consumer);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
      { ruleId: "local/probe", ruleType: "./pack.mjs:always-fails", message: "plugin ran" },
    ]);
  });

  it("reports both declaring configs when different plugins register the same type ID", async () => {
    const { preset, consumer, presetFile } = await createLocalPreset(
      "plugins: [./pack.mjs]\n",
      "plugins: [./pack.mjs]\n",
    );
    await Promise.all([
      copyFile(packFixture, path.join(preset, "pack.mjs")),
      copyFile(packFixture, path.join(consumer, "pack.mjs")),
    ]);
    const { code, stdout } = await runCli(["--format", "json"], consumer);
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      configErrors: [{
        message: expect.stringContaining(
          `duplicate rule type "./pack.mjs:always-fails" (first registered by ${presetFile})`,
        ),
        file: path.join(consumer, ".xlinter.yaml"),
      }],
    });
  });

  it("reports a missing relative plugin at its declaring file", async () => {
    const { consumer, presetFile } = await createLocalPreset("plugins: [./missing.mjs]\n");
    const { code, stdout } = await runCli(["--format", "json"], consumer);
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      configErrors: [{
        message: expect.stringContaining('cannot load plugin "./missing.mjs"'),
        file: presetFile,
      }],
    });
  });
});

describe("a YAML mapping with a collection as key", () => {
  const files = {
    yaml: ["data.yaml", "? [x, y]\n: k\n"],
    "yaml-multi": ["multi.yaml", "a: 1\n---\n? [x, y]\n: k\n"],
    frontmatter: ["page.md", "---\n? [x, y]\n: k\n---\n"],
  };

  // The yaml package warns about such a key and advises an option that xlinter does not have.
  it.each([
    { eq: "k", code: 0, findings: 0 },
    { eq: "other", code: 1, findings: 3 },
  ])("writes nothing to stderr when its value is compared with $eq", async ({ eq, code, findings }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-collection-key-"));
    fixtureDirs.push(dir);
    const rules = Object.fromEntries(Object.entries(files).map(([parse, [file]]) => [parse, {
      type: "nodes", targets: { include: [file] }, parse, select: "$['[ x, y ]']", requireMatch: true,
      assert: [{ path: "$", eq }],
    }]));
    await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify({ version: 1, discovery: "walk", rules }));
    for (const [name, content] of Object.values(files)) await writeFile(path.join(dir, name!), content!);

    expect(await runCli([], dir)).toMatchObject({ code, stderr: "" });
    const json = await runCli(["--format", "json"], dir);
    expect(json).toMatchObject({ code, stderr: "" });
    expect((JSON.parse(json.stdout) as RunResult).findings).toHaveLength(findings);
  });
});

describe("markdownlint rule overrides", () => {
  it.each([
    ["{}", "{ MD013: error }", "error"],
    ['{ line-length: "off" }', "{ MD013: error }", "error"],
    ['{ MD013: "off" }', "{ line-length: error }", "error"],
    ["{ line-length: warn }", "{ MD013: error }", "error"],
    ["{}", '{ MD013: error, line-length: "off" }', "error"],
    ["{}", '{ LiNe-LeNgTh: error, md013: "off" }', "error"],
    ["{}", '{ line-length: "off", MD013: error }', "off"],
    ["{ MD013: error }", '{ Line-Length: "off" }', "off"],
    ["{ line-length: warn }", '{ MD041: "off" }', "warn"],
  ])("resolves parent %s and child %s to %s", async (parent, child, expected) => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-rules-"));
    fixtureDirs.push(dir);
    await writeFile(path.join(dir, "parent.yaml"),
      `version: 1\nadapters:\n  markdownlint:\n    severity: note\n    rules: ${parent}\n`);
    await writeFile(path.join(dir, "check.yaml"),
      `version: 1\ndiscovery: walk\nextends: [./parent.yaml]\nadapters:\n  markdownlint:\n    rules: ${child}\n`);
    await writeFile(path.join(dir, "a.md"), "# Title\n\n" + "word ".repeat(24) + "end\n");

    const { code, stdout, stderr } = await runCli(["--config", "check.yaml", "--format", "json"], dir);
    expect(stderr).toBe("");
    const result = JSON.parse(stdout) as RunResult;
    expect(result.schemaVersion).toBe(1);
    expect(result.findings).toMatchObject(expected === "off" ? [] : [{
      ruleId: "markdownlint/MD013",
      sourceRuleId: "MD013",
      sourceRuleAliases: ["line-length"],
      severity: expected,
    }]);
    expect(result.failed).toBe(expected === "error");
    expect(code).toBe(expected === "error" ? 1 : 0);
  });
});

describe("markdownlint config files", () => {
  async function lintWithConfig(files: Record<string, string>, rules = "{}") {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-"));
    fixtureDirs.push(dir);
    await mkdir(path.join(dir, "styles"));
    await Promise.all([
      writeFile(
        path.join(dir, ".xlinter.yaml"),
        `version: 1\ndiscovery: walk\nadapters:\n  markdownlint:\n    config: .markdownlint.yaml\n    rules: ${rules}\n`,
      ),
      writeFile(path.join(dir, "a.md"), "A paragraph long enough to exceed a custom line limit.\n"),
      ...Object.entries(files).map(([name, content]) => writeFile(path.join(dir, name), content)),
    ]);
    const { code, stdout, stderr } = await runCli(["--format", "json"], dir);
    expect(stderr).toBe("");
    return { code, findings: (JSON.parse(stdout) as RunResult).findings };
  }

  it("inherits a rule disabled in a YAML parent", async () => {
    const result = await lintWithConfig({
      ".markdownlint.yaml": "extends: base.yaml\n",
      "base.yaml": "MD041: false\n",
    });
    expect(result).toEqual({ code: 0, findings: [] });
  });

  it("inherits nested JSON rule options and lets the child override inherited settings", async () => {
    const result = await lintWithConfig({
      ".markdownlint.yaml": "extends: styles/base.yaml\nMD041: true\n",
      "styles/base.yaml": "extends: shared.json\n",
      "styles/shared.json": '{"MD041":false,"MD013":{"line_length":20}}\n',
    });
    expect(result.code).toBe(1);
    expect(result.findings.map((finding) => finding.ruleId).sort()).toEqual([
      "markdownlint/MD013",
      "markdownlint/MD041",
    ]);
  });

  it("applies xlinter off overrides after loading an inherited rule", async () => {
    const result = await lintWithConfig(
      {
        ".markdownlint.yaml": "extends: base.yaml\n",
        "base.yaml": "MD041: false\nMD013: { line_length: 20 }\n",
      },
      '{ MD013: "off" }',
    );
    expect(result).toEqual({ code: 0, findings: [] });
  });

  it("keeps upstream options and disabled rules when assigning severity by alias", async () => {
    const result = await lintWithConfig(
      { ".markdownlint.yaml": "MD041: false\nMD013: { line_length: 20 }\n" },
      '{ line-length: warn, MD013: "off", first-line-h1: error }',
    );
    expect(result).toMatchObject({
      code: 0,
      findings: [{ ruleId: "markdownlint/MD013", severity: "warn" }],
    });
  });

  it("treats an empty file as defaults even with xlinter overrides", async () => {
    const result = await lintWithConfig({ ".markdownlint.yaml": "# no settings\n" }, '{ MD041: "off" }');
    expect(result).toEqual({ code: 0, findings: [] });
  });

  it.each<{ name: string; files: Record<string, string>; message: string }>([
    { name: "a missing parent", files: { ".markdownlint.yaml": "extends: absent.yaml\n" }, message: "absent.yaml" },
    {
      name: "a malformed parent",
      files: { ".markdownlint.yaml": "extends: base.yaml\n", "base.yaml": "MD041: [\n" },
      message: "Unable to parse",
    },
    {
      name: "a scalar parent",
      files: { ".markdownlint.yaml": "extends: base.yaml\n", "base.yaml": "MD041 false\n" },
      message: "markdownlint config must be an object",
    },
    {
      name: "an array parent",
      files: { ".markdownlint.yaml": "extends: base.yaml\n", "base.yaml": "- MD041\n" },
      message: "markdownlint config must be an object",
    },
    {
      name: "a non-string reference",
      files: { ".markdownlint.yaml": "extends: true\n" },
      message: "extends must be a string",
    },
    {
      name: "a reference containing a NUL byte",
      files: { ".markdownlint.yaml": '{"extends":"bad\\u0000path"}\n' },
      message: "extends must not contain NUL bytes",
    },
    {
      name: "a cycle",
      files: { ".markdownlint.yaml": "extends: base.yaml\n", "base.yaml": "extends: .markdownlint.yaml\n" },
      message: "extends cycle",
    },
  ])("reports $name as a config finding", async ({ files, message }) => {
    const result = await lintWithConfig(files);
    expect(result.code).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      ruleId: "markdownlint",
      kind: "parse-error",
      locator: { file: ".markdownlint.yaml" },
      message: expect.stringContaining(message),
    });
  });
});

describe("configured roots", () => {
  async function rootFixture(discovery: string, root: string): Promise<string> {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-root-")));
    fixtureDirs.push(cwd);
    await writeFile(path.join(cwd, "good.md"), "# Example\n");
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery,
      roots: [{ path: root }],
      rules: {},
    }));
    return cwd;
  }

  it.each(["walk", "auto", "tracked"])("rejects a file root with %s discovery", async (discovery) => {
    const cwd = await rootFixture(discovery, "good.md");
    const message = `root is not a directory: good.md (${path.join(cwd, "good.md")})`;
    expect(await runCli([], cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: `config error: ${message} (${path.join(cwd, ".xlinter.yaml")})\n`,
    });
  });

  it("reports a symlink to a file by its configured name when listing targets", async () => {
    const cwd = await rootFixture("walk", "alias.md");
    await symlink("good.md", path.join(cwd, "alias.md"));
    const { code, stdout, stderr } = await runCli(["--list-targets", "--format", "json"], cwd);
    expect(code).toBe(2);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [{
        message: `root is not a directory: alias.md (${path.join(cwd, "alias.md")})`,
        file: path.join(cwd, ".xlinter.yaml"),
      }],
    });
  });

  it("distinguishes a missing root from a file root", async () => {
    const cwd = await rootFixture("walk", "missing");
    const message = `root does not exist: missing (${path.join(cwd, "missing")})`;
    expect(await runCli([], cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: `config error: ${message} (${path.join(cwd, ".xlinter.yaml")})\n`,
    });
  });
});

describe("built CLI (dist/cli/main.js)", () => {
  it("lint on basic repo exits 1 and --format json emits the schemaVersion-1 envelope", async () => {
    const { code, stdout } = await runCli(["--format", "json"], repo("basic"));
    expect(code).toBe(1);
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      failed: boolean;
      findings: { ruleId: string; kind: string }[];
      instances: unknown[];
      summary: unknown;
    };
    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.failed).toBe(true);
    expect(envelope.findings.some((f) => f.ruleId === "local/doc-names")).toBe(true);
    expect(envelope.instances.length).toBeGreaterThan(0);
  });

  it("lint on clean repo exits 0", async () => {
    const { code } = await runCli([], repo("clean"));
    expect(code).toBe(0);
  });

  it("reports one passing rollup for lexical aliases of the same root", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-root-alias-"));
    fixtureDirs.push(cwd);
    await mkdir(path.join(cwd, "a"));
    await writeFile(path.join(cwd, "a", "good.md"), "# Example\n");
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      roots: [{ path: "a" }, { path: "./a/" }],
      rules: { names: { type: "file-name", onEmpty: "error", pattern: "^[a-z-]+[.]md$" } },
    }));

    const { code, stdout, stderr } = await runCli(["--format", "json"], cwd);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({
      failed: false,
      findings: [],
      instances: [{ ruleId: "local/names", root: "a", outcome: "pass", findingCount: 0, targetsMatched: 1 }],
    });
    expect(code).toBe(0);
  });

  it("omits root when every other root is a symlink to the config directory", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-root-symlink-"));
    fixtureDirs.push(cwd);
    await writeFile(path.join(cwd, "Bad_X.md"), "# Example\n");
    await symlink(".", path.join(cwd, "self"));
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      ignore: [".xlinter.yaml", "self"],
      roots: [{ path: "." }, { path: "self" }],
      rules: { names: { type: "file-name", onEmpty: "error", pattern: "^[a-z-]+[.]md$" } },
    }));

    const [json, listed] = await Promise.all([
      runCli(["--format", "json"], cwd),
      runCli(["--list-targets"], cwd),
    ]);
    const result = JSON.parse(json.stdout) as RunResult;
    expect(result.findings.map((f) => f.locator.file)).toEqual(["Bad_X.md"]);
    expect(result.findings[0]).not.toHaveProperty("root");
    expect(result.instances).toHaveLength(1);
    expect(result.instances[0]).not.toHaveProperty("root");
    expect(json.code).toBe(1);
    expect(listed).toEqual({ code: 0, stderr: "", stdout: "Bad_X.md\n" });
  });

  it("counts note findings in JSON and human output without failing on warnings", async () => {
    const cwd = repo("note-finding");
    const [json, human] = await Promise.all([
      runCli(["--format", "json", "--fail-on", "warn"], cwd),
      runCli(["--fail-on", "warn"], cwd),
    ]);

    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      findings: [{ ruleId: "local/advisory", severity: "note" }],
      notes: [],
      instances: [{ ruleId: "local/advisory", outcome: "pass", findingCount: 1 }],
      summary: { errors: 0, warns: 0, notes: 0, noteFindings: 1, exemptionErrors: 0 },
    });
    expect(human.code).toBe(0);
    expect(human.stdout.trimEnd().split("\n").at(-1)).toMatch(/^PASS: .*1 note finding/);
  });

  it("attributes stale exemption errors to the audit in JSON and human output", async () => {
    const cwd = repo("exemptions-stale");
    const [json, human] = await Promise.all([
      runCli(["--format", "json"], cwd),
      runCli([], cwd),
    ]);

    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      findings: [{ ruleId: "local/pairing", ruleType: "exemptions", severity: "error" }],
      instances: [{ ruleId: "local/pairing", outcome: "pass", findingCount: 0 }],
      summary: { errors: 1, noteFindings: 0, exemptionErrors: 1, instances: 1 },
    });
    expect(human.code).toBe(1);
    expect(human.stdout.trimEnd().split("\n").at(-1)).toMatch(/^FAIL: 1 error.*1 from exemption audit/);
  });

  it("preserves a raw-text finding and prints the parse-only advisory", async () => {
    const { code, stdout } = await runCli(["comment.yaml"], repo("forbidden-tokens-parse-only"));
    expect(code).toBe(1);
    expect(stdout).toContain('comment.yaml:1: [error] local/scan — forbidden token "secret" found');
    expect(stdout).toContain('NOTE: Rule "local/scan" scans raw text because "parse" is set without "select".');
    expect(stdout).toContain('Add select: "$" to scan each parsed document, or remove "parse"');
  });

  it("reports the parse-only advisory in JSON without failing on warnings", async () => {
    const { code, stdout } = await runCli(
      ["clean.yaml", "--format", "json", "--fail-on", "warn"],
      repo("forbidden-tokens-parse-only"),
    );
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 1,
      failed: false,
      findings: [],
      notes: [{ ruleId: "local/scan", message: expect.stringContaining('Add select: "$"') }],
      summary: { notes: 1, warns: 0, noteFindings: 0 },
    });
  });

  it("validate-config on basic repo's config exits 0", async () => {
    const { code, stdout } = await runCli(["validate-config", ".xlinter.yaml"], repo("basic"));
    expect(code).toBe(0);
    expect(stdout).toContain("ok:");
  });

  it.each([
    { args: ["validate-config"], code: 0, stdout: "ok:" },
    { args: [], code: 1, stdout: "[error] local/doc-names" },
  ])("reports an unmatched 'off' in human output with exit $code", async (testCase) => {
    const { code, stdout } = await runCli(testCase.args, repo("unmatched-off"));
    expect(code).toBe(testCase.code);
    expect(stdout).toContain(testCase.stdout);
    expect(stdout).toMatch(/NOTE: .*"local\/doc-nmaes".*\.xlinter\.yaml/);
  });

  it.each([
    { command: "validate-config", args: ["validate-config"] },
    { command: "lint", args: [] },
  ])("rejects an override before definition after an unmatched 'off' in $command", async ({ args }) => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-early-override-")));
    fixtureDirs.push(cwd);
    const override = path.join(cwd, "tune.yaml");
    await Promise.all([
      writeFile(path.join(cwd, ".xlinter.yaml"), `version: 1
discovery: walk
extends: [./optout.yaml, ./tune.yaml, ./defs.yaml]
`),
      writeFile(path.join(cwd, "optout.yaml"), 'version: 1\nrules: { todo: "off" }\n'),
      writeFile(override, "version: 1\nrules: { local/todo: { severity: warn } }\n"),
      writeFile(path.join(cwd, "defs.yaml"), "version: 1\nrules: { todo: { type: text, forbid: [TODO] } }\n"),
    ]);

    const result = await runCli([...args, "--format", "json"], cwd);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout).configErrors).toEqual([{
      file: override,
      path: "rules.local/todo",
      message: 'rule instance "local/todo" has no "type" and no earlier layer defines it',
    }]);
  });

  it("includes unmatched 'off' notes in JSON validation and lint outputs", async () => {
    const cwd = repo("unmatched-off");
    const validation = await runCli(["validate-config", "--format", "json"], cwd);
    const lint = await runCli(["--format", "json"], cwd);
    const notes = [
      { ruleId: "local/doc-nmaes", message: expect.stringContaining('"local/doc-nmaes"') },
    ];
    expect(validation.code).toBe(0);
    expect(JSON.parse(validation.stdout)).toMatchObject({
      schemaVersion: 1,
      valid: true,
      instances: ["local/doc-names"],
      notes,
    });
    expect(lint.code).toBe(1);
    expect(JSON.parse(lint.stdout)).toMatchObject({
      schemaVersion: 1,
      findings: [{ ruleId: "local/doc-names" }],
      notes,
      summary: { notes: 1, instances: 1 },
    });
  });

  it("validate-config on an unknown-key config exits 2 with a configErrors envelope", async () => {
    const { code, stdout } = await runCli(
      ["validate-config", ".xlinter.yaml", "--format", "json"],
      repo("bad-config"),
    );
    expect(code).toBe(2);
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      configErrors: { message: string }[];
    };
    expect(envelope.schemaVersion).toBe(1);
    expect(Array.isArray(envelope.configErrors)).toBe(true);
    expect(envelope.configErrors.length).toBeGreaterThan(0);
  });

  describe("validate-config checks rule types and options as lint does", () => {
    const invalidConfigs = [
      {
        name: "an unknown rule type",
        rules: ["  a:", "    type: no-such-type"],
        error: 'unknown rule type "no-such-type" for instance "local/a" (no plugins configured)',
      },
      {
        name: "a missing required option",
        rules: ["  b:", "    type: file-name"],
        error: 'invalid options for "local/b" (file-name): Invalid input: expected string',
      },
      {
        name: "a malformed file-name pattern",
        rules: ["  file-pattern:", "    type: file-name", '    pattern: "("'],
        error: 'invalid options for "local/file-pattern" (file-name): invalid regex:',
        expectedPath: "rules.local/file-pattern.pattern",
      },
      {
        name: "a malformed first-heading pattern",
        rules: ["  heading:", "    type: first-heading", '    pattern: "["'],
        error: 'invalid options for "local/heading" (first-heading): invalid regex:',
        expectedPath: "rules.local/heading.pattern",
      },
      {
        name: "a malformed first-heading stem template",
        rules: ["  heading-template:", "    type: first-heading", '    pattern: "^(${stem}$"'],
        error: 'invalid options for "local/heading-template" (first-heading): invalid regex:',
        expectedPath: "rules.local/heading-template.pattern",
      },
      {
        name: "a reserved selector",
        rules: [
          "  c:",
          "    type: nodes",
          "    parse: yaml",
          '    select: "$..x"',
          '    assert: [{ path: "$.a", required: true }]',
        ],
        error: "recursive descent '..' is reserved",
      },
      {
        name: "a quoted union selector",
        rules: [
          "  d:",
          "    type: nodes",
          "    parse: yaml",
          '    select: "$[\'a\',\'b\']"',
          '    assert: [{ path: "$", required: true }]',
        ],
        error: "union selectors '[a,b]' are reserved",
      },
      {
        name: "a decode path with a backslash inside quotes",
        rules: [
          "  escape:",
          "    type: nodes",
          "    parse: yaml",
          "    decode: { path: '$[\"a\\nb\"]', as: yaml }",
          '    select: "$"',
          '    assert: [{ path: "$", required: true }]',
        ],
        error: 'invalid options for "local/escape" (nodes): backslashes inside quotes are reserved',
        expectedPath: "rules.local/escape.decode.path",
      },
      {
        name: "a cross-file value with a leading zero in an index",
        rules: [
          "  leading-zero:",
          "    type: cross-file",
          "    left: { file: a.yaml, parse: yaml, value: '$.items[01]' }",
          "    right: { file: b.yaml, parse: yaml, value: '$.x' }",
          "    relation: eq",
        ],
        error: 'invalid options for "local/leading-zero" (cross-file): invalid index [01]',
        expectedPath: "rules.local/leading-zero.left.value",
      },
      {
        name: "a reserved node-table row selector",
        rules: [
          "  table:",
          "    type: node-table",
          "    parse: yaml",
          '    select: "$.rows[*]"',
          '    key: "$.id"',
          '    rows: { a: { "$..deep": { eq: 1 } } }',
        ],
        error: 'invalid options for "local/table" (node-table): recursive descent',
        expectedPath: "rules.local/table.rows.a.$..deep",
      },
      {
        name: "a node-table row field that is neither a column, selector, nor bare identifier",
        rules: [
          "  table-field:",
          "    type: node-table",
          "    parse: yaml",
          '    select: "$.rows[*]"',
          '    key: "$.id"',
          '    rows: { a: { "a.b": { eq: 1 } } }',
        ],
        error:
          'invalid options for "local/table-field" (node-table): field "a.b" is neither a declared column, a \'$...\' selector, nor a bare field name',
        expectedPath: "rules.local/table-field.rows.a.a.b",
      },
    ];

    async function writeConfig(rules: string[]): Promise<string> {
      const dir = await mkdtemp(path.join(tmpdir(), "xlinter-validate-"));
      fixtureDirs.push(dir);
      const config = ["version: 1", "discovery: walk", "rules:", ...rules, ""].join("\n");
      await writeFile(path.join(dir, ".xlinter.yaml"), config);
      return dir;
    }

    it.each(invalidConfigs)("exits 2 for $name with lint's error", async ({ rules, error }) => {
      const dir = await writeConfig(rules);
      const validation = await runCli(["validate-config"], dir);
      const lint = await runCli([], dir);
      expect(lint.code).toBe(2);
      expect(lint.stderr).toContain(error);
      expect(validation).toEqual({ code: 2, stdout: "", stderr: lint.stderr });
    });

    it.each([
      { command: "validate-config", args: ["validate-config"] },
      { command: "lint", args: [] },
    ])("$command reports every invalid instance in one configErrors envelope", async ({ args }) => {
      const dir = await writeConfig(invalidConfigs.flatMap((c) => c.rules));
      const { code, stdout } = await runCli([...args, "--format", "json"], dir);
      expect(code).toBe(2);
      expect(JSON.parse(stdout)).toMatchObject({
        schemaVersion: 1,
        configErrors: invalidConfigs.map(({ error, expectedPath }) => ({
          message: expect.stringContaining(error),
          ...(expectedPath === undefined ? {} : { path: expectedPath }),
        })),
      });
    });

    it.each([
      { command: "validate-config", args: ["validate-config"] },
      { command: "lint", args: [] },
    ])("$command locates ineffective and contradictory structured assertions", async ({ args }) => {
      const dir = await writeConfig([
        "  fields:",
        "    type: nodes",
        "    targets: { include: [app.json] }",
        "    parse: json",
        '    select: "$"',
        "    assert:",
        '      - { path: "$.name" }',
        '      - { path: "$.version", scan: { extract: v } }',
        '      - { path: "$.version", scan: { extract: v, minCount: 0 } }',
        '      - { path: "$.version", required: true, absent: true }',
        '      - { path: "$.version", required: true, scan: { extract: v, each: {}, allowEmpty: true } }',
        "  table:",
        "    type: node-table",
        "    targets: { include: [app.json] }",
        "    parse: json",
        '    select: "$"',
        '    key: "$.id"',
        "    common:",
        '      - { path: "$.name" }',
        '      - { path: "$.version", scan: { extract: v, first: {}, minCount: 0 } }',
        '      - { path: "$.version", required: true, absent: true }',
        "    rows:",
        "      app:",
        "        name: { required: true, absent: true }",
        "        version: { scan: { extract: v } }",
      ]);
      const file = path.join(await realpath(dir), ".xlinter.yaml");
      await writeFile(path.join(dir, "app.json"), '{"id":"app","version":"x"}');
      const error = (option: string, advice: string) => ({
        file, path: `rules.local/${option}`, message: expect.stringContaining(advice),
      });
      const result = await runCli([...args, "--format", "json"], dir);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout).configErrors).toEqual([
        error("fields.assert.0.path", "required: true"),
        error("fields.assert.1.scan", "minCount: 1"),
        error("fields.assert.2.scan", "minCount: 1"),
        error("fields.assert.3.absent", "absent: true"),
        error("fields.assert.4.scan", "minCount: 1"),
        error("table.common.0.path", "required: true"),
        error("table.common.1.scan", "minCount: 1"),
        error("table.common.2.absent", "absent: true"),
        error("table.rows.app.name.absent", "absent: true"),
        error("table.rows.app.version.scan", "minCount: 1"),
      ]);
    });

    it("accepts effective structured assertions and still enforces them at lint time", async () => {
      const dir = await writeConfig([
        "  fields:",
        "    type: nodes",
        "    targets: { include: [app.json] }",
        "    parse: json",
        '    select: "$"',
        "    assert:",
        '      - { path: "$.id", required: true }',
        '      - { path: "$.optional", eq: false }',
        '      - { path: "$.old", absent: true }',
        '      - { path: "$.version", scan: { extract: v, minCount: 1 } }',
        '      - { path: "$.version", scan: { extract: x, setEq: [] } }',
        '      - { path: "$.version", scan: { extract: v, each: {} } }',
        '      - { path: "$.version", scan: { extract: x, each: { eq: y }, minCount: 0 } }',
        "  table:",
        "    type: node-table",
        "    targets: { include: [app.json] }",
        "    parse: json",
        '    select: "$"',
        '    key: "$.id"',
        '    common: [{ path: "$.optional", required: false, eq: false }]',
        "    rows:",
        "      app:",
        "        name: {}",
        "        old: { absent: true }",
        "        optional: { required: false, eq: false }",
        "        version: { scan: { extract: x, first: { eq: y }, allowEmpty: true } }",
      ]);
      const file = path.join(dir, "app.json");
      await writeFile(file, '{"id":"app","name":"example","version":"v1"}');
      expect((await runCli(["validate-config"], dir)).code).toBe(0);
      const clean = await runCli([], dir);
      expect(clean.code).toBe(0);
      expect(clean.stdout).toContain("2 pass");

      await writeFile(file, '{"id":"app","version":"x"}');
      const lint = await runCli(["--format", "json"], dir);
      expect(lint.code).toBe(1);
      const findings = (JSON.parse(lint.stdout) as RunResult).findings;
      expect(findings).toMatchObject([
        { kind: "absence", message: expect.stringContaining("scan /v/") },
        { kind: "mismatch", message: expect.stringContaining("scan set mismatch") },
        { kind: "absence", message: expect.stringContaining("scan /v/") },
        { kind: "mismatch", message: expect.stringContaining("extraction of $.version") },
        { kind: "absence", message: expect.stringContaining("$.name matched nothing") },
        { kind: "mismatch", message: expect.stringContaining("first extraction of $.version") },
      ]);
    });

    it("accepts stem templates, row selectors, and non-identifier column names", async () => {
      const dir = await writeConfig([
        "  heading:",
        "    type: first-heading",
        '    targets: { include: ["guide+.md"] }',
        '    pattern: "^${stem}$"',
        "  named-capture:",
        "    type: first-heading",
        '    targets: { include: ["guide.md"] }',
        '    pattern: "^(?<${stem}>guide)$"',
        "  table:",
        "    type: node-table",
        '    targets: { include: ["data.yaml"] }',
        "    parse: yaml",
        '    select: "$.rows[*]"',
        '    key: "$.id"',
        '    columns: { "$..deep": { path: "$.deep" }, "a.b": { path: "$.a.b" } }',
        '    rows: { a: { "$..deep": { eq: 1 }, "$.nested.value": { eq: 2 }, "a.b": { eq: 3 } } }',
      ]);
      await Promise.all([
        writeFile(path.join(dir, "guide+.md"), "# guide+\n"),
        writeFile(path.join(dir, "guide.md"), "# guide\n"),
        writeFile(
          path.join(dir, "data.yaml"),
          "rows: [{ id: a, deep: 1, nested: { value: 2 }, a: { b: 3 } }]\n",
        ),
      ]);

      const validation = await runCli(["validate-config"], dir);
      expect(validation).toMatchObject({ code: 0, stderr: "" });
      const lint = await runCli([], dir);
      expect(lint).toMatchObject({ code: 0, stderr: "" });
      expect(lint.stdout).toContain("3 pass");
    });

    it("reports the file's substituted stem pattern for first-heading absence in human and json output", async () => {
      const dir = await writeConfig([
        "  title:",
        "    type: first-heading",
        '    targets: { include: ["*.md"] }',
        '    pattern: "^${stem}$"',
      ]);
      await Promise.all([
        writeFile(path.join(dir, "release-notes.md"), "No heading here.\n"),
        writeFile(path.join(dir, "user-guide.md"), "# Something else\n"),
      ]);

      const human = await runCli([], dir);
      expect(human).toMatchObject({ code: 1, stderr: "" });
      expect(human.stdout).toContain("expected: ^release-notes$  found: no H1");
      expect(human.stdout).toContain("expected: ^user-guide$  found: Something else");
      expect(human.stdout).not.toContain("${stem}");

      const json = await runCli(["--format", "json"], dir);
      expect(json).toMatchObject({ code: 1, stderr: "" });
      expect(json.stdout).not.toContain("${stem}");
      const parsed = JSON.parse(json.stdout) as RunResult;
      const byFile = new Map(parsed.findings.map((f) => [f.locator.file, f]));
      expect(byFile.get("release-notes.md")).toMatchObject({
        severity: "error",
        kind: "absence",
        message: "no first-level heading found",
        locator: { file: "release-notes.md", line: 1 },
        expected: "^release-notes$",
        found: "no H1",
      });
      expect(byFile.get("user-guide.md")).toMatchObject({
        severity: "error",
        kind: "mismatch",
        locator: { file: "user-guide.md", line: 1 },
        expected: "^user-guide$",
        found: "Something else",
      });
    });

    it("rejects invalid node-table row fields at config load regardless of row presence", async () => {
      const dir = await writeConfig([
        "  table:",
        "    type: node-table",
        '    targets: { include: ["data.yaml"] }',
        "    parse: yaml",
        '    select: "$.rows[*]"',
        '    key: "$.id"',
        '    rows: { a: { "123": { eq: 3 }, "a.b": { eq: 1 }, "": { eq: 2 } } }',
      ]);
      for (const id of ["a", "b"]) {
        await writeFile(path.join(dir, "data.yaml"), `rows: [{ id: ${id}, a: { b: 1 } }]\n`);
        const { code, stdout } = await runCli(["--format", "json"], dir);
        expect(code).toBe(2);
        expect(JSON.parse(stdout)).toMatchObject({
          schemaVersion: 1,
          configErrors: [
            {
              path: "rules.local/table.rows.a.123",
              message: expect.stringContaining('field "123" is neither a declared column'),
            },
            {
              path: "rules.local/table.rows.a.a.b",
              message: expect.stringContaining('field "a.b" is neither a declared column'),
            },
            {
              path: "rules.local/table.rows.a.",
              message: expect.stringContaining('field "" is neither a declared column'),
            },
          ],
        });
      }
    });

    it("loads plugins without deprecation notes for qualified types and notes deprecated aliases", async () => {
      const clean = await runCli(["validate-config"], repo("plugin-rule"));
      expect(clean).toMatchObject({ code: 0, stderr: "" });
      expect(clean.stdout).toContain("(1 rule instance(s))");
      expect(clean.stdout).not.toContain("NOTE:");

      const dir = await mkdtemp(path.join(tmpdir(), "xlinter-validate-alias-"));
      fixtureDirs.push(dir);
      await writeFile(path.join(dir, "pack.mjs"), pluginPackSource("current-name", { aliases: ["old-name"] }));
      await writeFile(path.join(dir, ".xlinter.yaml"), "version: 1\ndiscovery: walk\nplugins: [./pack.mjs]\nrules:\n  a:\n    type: old-name\n");
      const aliased = await runCli(["validate-config"], dir);
      expect(aliased).toMatchObject({ code: 0, stderr: "" });
      expect(aliased.stdout).toContain('NOTE: rule type "old-name" is a deprecated alias of "./pack.mjs:current-name"');
    });

    it("reports an unsupported engine range as a syntax error rather than a version mismatch", async () => {
      const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-engine-range-")));
      fixtureDirs.push(dir);
      const configFile = path.join(dir, ".xlinter.yaml");
      await writeFile(configFile, 'version: 1\nengine: ">= 0.1.0"\n');

      const human = await runCli(["validate-config"], dir);
      expect(human.code).toBe(2);
      expect(human.stdout).toBe("");
      expect(human.stderr).toContain('invalid engine range ">= 0.1.0"');
      expect(human.stderr).toContain('unsupported syntax near ">="');
      expect(human.stderr).toContain("supported syntax:");
      expect(human.stderr).not.toContain("but this xlinter is");
      expect(human.stderr).toContain(`(${configFile} engine)`);

      const json = await runCli(["validate-config", "--format", "json"], dir);
      expect(json.code).toBe(2);
      expect(json.stderr).toBe("");
      expect(JSON.parse(json.stdout)).toMatchObject({
        schemaVersion: 1,
        configErrors: [
          {
            file: configFile,
            path: "engine",
            message: expect.stringContaining('invalid engine range ">= 0.1.0"'),
          },
        ],
      });
    });
  });

  it("reports an unmet engine range before the schema errors, in human and JSON output", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-engine-unmet-")));
    fixtureDirs.push(dir);
    const file = path.join(dir, ".xlinter.yaml");
    await writeFile(file, 'version: 1\nengine: ">=99.0.0"\nfutureKey: true\n');
    const unmet = `config requires engine ">=99.0.0" but this xlinter is ${engineVersion()}`;
    const unknownKey = 'Unrecognized key: "futureKey"';

    expect(await runCli([], dir)).toEqual({
      code: 2,
      stdout: "",
      stderr: `config error: ${unmet} (${file})\nconfig error: ${unknownKey} (${file})\n`,
    });
    const json = await runCli(["--format", "json"], dir);
    expect(json).toMatchObject({ code: 2, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [
        { message: unmet, file },
        { message: unknownKey, file },
      ],
    });
  });

  it("exits 2 for a --rules id with no enabled instance, in human and JSON output", async () => {
    const cwd = repo("clean");
    const message = 'no enabled rule instance "no-such-rule" in the resolved config';
    const human = await runCli(["--rules", "no-such-rule"], cwd);
    expect(human).toEqual({
      code: 2,
      stdout: "",
      stderr: `config error: ${message} (${path.join(cwd, ".xlinter.yaml")})\n`,
    });
    const json = await runCli(["--rules", "no-such-rule", "--format", "json"], cwd);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      configErrors: [{ message }],
    });
  });

  it("runs the instances a valid --rules list names", async () => {
    const { code, stdout } = await runCli(["--rules", "local/doc-names"], repo("clean"));
    expect(code).toBe(0);
    expect(stdout).toContain("PASS: 1 rule instance(s)");
  });

  it("resolves a bare preset from the extending config's node_modules", async () => {
    const dir = await createPresetFixture({ exports: { "./xlinter.yaml": "./xlinter.yaml" } });
    const { code, stdout, stderr } = await runCli(["--config", "config/.xlinter.yaml"], dir);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("PASS:");
  });

  it("resolves an import-only preset from a path containing spaces", async () => {
    const dir = await createPresetFixture({
      exports: { "./xlinter.yaml": { import: "./xlinter.yaml" } },
      prefix: "xlinter preset ",
    });
    const { code, stdout, stderr } = await runCli(["validate-config", "config/.xlinter.yaml"], dir);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("ok:");
  });

  it("reports a missing preset export as a config error", async () => {
    const dir = await createPresetFixture({ exports: { "./other.yaml": "./xlinter.yaml" } });
    const { code, stderr } = await runCli(["validate-config", "config/.xlinter.yaml"], dir);
    expect(code).toBe(2);
    expect(stderr).toContain(
      'cannot resolve extends "@acme/preset" — a preset package must export "./xlinter.yaml"',
    );
    expect(stderr).toContain("Package subpath");
    expect(stderr).toContain(path.join(dir, "config", ".xlinter.yaml"));
  });

  it("reports an exported preset file that does not exist as a config error", async () => {
    const dir = await createPresetFixture({ exports: { "./xlinter.yaml": "./missing.yaml" } });
    const { code, stderr } = await runCli(["validate-config", "config/.xlinter.yaml"], dir);
    expect(code).toBe(2);
    expect(stderr).toContain('cannot resolve extends "@acme/preset"');
    expect(stderr).toContain("Cannot find module");
    expect(stderr).toContain(path.join(dir, "config", ".xlinter.yaml"));
  });

  it("selects the import branch of a conditional preset export", async () => {
    const dir = await createPresetFixture({
      exports: {
        "./xlinter.yaml": {
          require: "./require.yaml",
          import: "./xlinter.yaml",
          default: "./default.yaml",
        },
      },
      files: { "require.yaml": PRESET_POISON, "default.yaml": PRESET_POISON },
    });
    const { code, stdout, stderr } = await runCli(["validate-config", "config/.xlinter.yaml"], dir);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("(0 rule instance(s))");
  });

  it("does not consult Node --conditions for a preset export", async () => {
    const dir = await createPresetFixture({
      exports: {
        "./xlinter.yaml": { "xlinter-test": "./conditional.yaml", default: "./xlinter.yaml" },
      },
      files: { "conditional.yaml": PRESET_POISON },
    });
    const { code, stdout, stderr } = await runCli(
      ["validate-config", "config/.xlinter.yaml"],
      dir,
      ["--conditions=xlinter-test"],
    );
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("(0 rule instance(s))");
  });

  it("selects a preset variant through a subpath export", async () => {
    const dir = await createPresetFixture({
      exports: { "./xlinter.yaml": "./xlinter.yaml", "./strict/xlinter.yaml": "./strict.yaml" },
      files: { "strict.yaml": PRESET_ONE_RULE },
      extend: "@acme/preset/strict",
    });
    const { code, stdout, stderr } = await runCli(["validate-config", "config/.xlinter.yaml"], dir);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("(1 rule instance(s))");
  });

  it("rules --format json exits 0 and lists the 9 builtin rule types", async () => {
    const { code, stdout } = await runCli(["rules", "--format", "json"], projectRoot);
    expect(code).toBe(0);
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      ruleTypes: { type: string }[];
    };
    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.ruleTypes).toHaveLength(9);
    expect(envelope.ruleTypes.map((r) => r.type).sort()).toEqual([
      "cross-file",
      "file-name",
      "file-pairing",
      "first-heading",
      "forbidden-tokens",
      "index-completeness",
      "node-table",
      "nodes",
      "text",
    ]);
  });

  it("explain file-name exits 0 and prints the doc page", async () => {
    const { code, stdout } = await runCli(["explain", "file-name"], projectRoot);
    expect(code).toBe(0);
    expect(stdout).toContain("# file-name");
  });
});

function pluginPackSource(
  name: string,
  opts: { aliases?: string[]; message?: string; docFile?: string } = {},
): string {
  const docs = opts.docFile
    ? `fileURLToPath(new URL(${JSON.stringify(opts.docFile)}, import.meta.url))`
    : '"/dev/null"';
  const report = opts.message
    ? `ctx.report({ kind: "other", message: ${JSON.stringify(opts.message)}, locator: { file: "." } });`
    : "";
  return `import { fileURLToPath } from "node:url";
export const rules = [{ type: ${JSON.stringify(name)}, meta: { summary: "Plugin rule ${name}", docsFile: ${docs}, defaultSeverity: "warn", remediation: "Example remediation.", onUnobservable: "error", ${opts.aliases ? `aliases: ${JSON.stringify(opts.aliases)},` : ""} optionsSchema: { safeParse: (v) => ({ success: true, data: v }) } }, check(ctx) { ${report} } }];\n`;
}

describe("plugin rule types through the built CLI", () => {
  async function createPluginDir(files: Record<string, string>): Promise<string> {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-plugin-cli-")));
    fixtureDirs.push(dir);
    await Promise.all(Object.entries(files).map(([n, c]) => writeFile(path.join(dir, n), c)));
    return dir;
  }

  it("reports nested decode positions from a plugin in both output formats", async () => {
    const dir = await createPluginDir({
      "release.yaml": "outer: |\n  pad: 0\n  inner: |\n    mode: lax\n",
      "twice.mjs": `export const rules = [{
        type: "decode-twice",
        meta: {
          summary: "Check the nested mode",
          docsFile: "/dev/null",
          defaultSeverity: "error",
          remediation: "Set mode to strict.",
          onUnobservable: "error",
          optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        },
        async check(ctx) {
          const doc = await ctx.readDoc(ctx.targets[0], "yaml");
          const outer = doc.select("$.outer")[0].decode("yaml");
          const inner = outer.doc.select("$.inner")[0].decode("yaml");
          ctx.report({
            kind: "other",
            message: "degraded=" + outer.degraded + "," + inner.degraded,
            locator: inner.doc.select("$.mode")[0].locator,
          });
        },
      }];`,
      ".xlinter.yaml": `version: 1
discovery: walk
plugins: [./twice.mjs]
rules:
  nested:
    type: ./twice.mjs:decode-twice
    targets: { include: [release.yaml] }
`,
    });
    const json = await runCli(["--format", "json"], dir);
    expect(json).toMatchObject({ code: 1, stderr: "" });
    expect((JSON.parse(json.stdout) as RunResult).findings).toMatchObject([{
      message: "degraded=false,false",
      locator: { file: "release.yaml", line: 4, column: 11, docPath: "$.mode", embeddedIn: "$.inner" },
    }]);
    const human = await runCli([], dir);
    expect(human).toMatchObject({ code: 1, stderr: "" });
    expect(human.stdout).toContain("release.yaml:4: [error] local/nested");
  });

  it("prints a plugin finding whose found and expected values are not strings", async () => {
    const dir = await createPluginDir({
      "a.md": "# A\n",
      "pack.mjs": pluginPackSource("count").replace(
        "check(ctx) {  }",
        'check(ctx) { ctx.report({ kind: "mismatch", message: "wrong count", locator: { file: "a.md" }, expected: [4], found: 5 }); }',
      ),
      ".xlinter.yaml": "version: 1\ndiscovery: walk\nplugins: [./pack.mjs]\nrules:\n  count: { type: ./pack.mjs:count }\n",
    });
    const human = await runCli([], dir);
    expect(human).toMatchObject({ code: 0, stderr: "" });
    expect(human.stdout).toContain("    expected: 4  found: 5\n");
    const json = await runCli(["--format", "json"], dir);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(json.stdout) as RunResult).findings).toMatchObject([{ expected: [4], found: 5 }]);
  });

  it("runs a plugin rule by qualified type without deprecation notes and exposes it via rules and explain", async () => {
    const dir = await createPluginDir({
      "my-rule.md": "# my-rule\n\nPlugin documentation body.\n",
      "pack.js": pluginPackSource("my-rule", { docFile: "./my-rule.md" }),
      "x.md": "x\n",
      ".xlinter.yaml": "version: 1\ndiscovery: walk\nignore: [.xlinter.yaml, pack.js, my-rule.md]\nplugins: [./pack.js]\nrules:\n  probe:\n    type: ./pack.js:my-rule\n",
    });

    const lint = await runCli(["--format", "json"], dir);
    expect(lint).toMatchObject({ code: 0, stderr: "" });
    const result = JSON.parse(lint.stdout) as RunResult;
    expect(result.notes).toEqual([]);
    expect(result.instances).toMatchObject([{ ruleId: "local/probe", ruleType: "./pack.js:my-rule", outcome: "pass" }]);

    const rulesJson = await runCli(["rules", "--format", "json"], dir);
    expect(rulesJson).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(rulesJson.stdout) as { ruleTypes: { type: string; summary: string }[] }).ruleTypes)
      .toContainEqual(expect.objectContaining({ type: "./pack.js:my-rule", summary: "Plugin rule my-rule" }));

    const rulesHuman = await runCli(["rules", "--check-docs"], dir);
    expect(rulesHuman).toMatchObject({ code: 0, stderr: "" });
    expect(rulesHuman.stdout).toContain("./pack.js:my-rule");

    expect(await runCli(["explain", "./pack.js:my-rule"], dir))
      .toEqual({ code: 0, stderr: "", stdout: "# my-rule\n\nPlugin documentation body.\n" });

    const explainedInstance = await runCli(["explain", "local/probe"], dir);
    expect(explainedInstance).toMatchObject({ code: 0, stderr: "" });
    expect(explainedInstance.stdout).toContain("type: ./pack.js:my-rule");
    expect(explainedInstance.stdout).toContain("severity: warn");
    expect(explainedInstance.stdout).toContain("Plugin documentation body.");

    const missingType = await runCli(["explain", "./pack.js:no-such"], dir);
    expect(missingType.code).toBe(2);
    expect(missingType.stderr).toContain('unknown rule "./pack.js:no-such"');

    // Explicit --config works from a directory with no .xlinter.yaml.
    const emptyDir = await createPluginDir({});
    const cfg = path.join(dir, ".xlinter.yaml");
    expect((await runCli(["rules", "--config", cfg], emptyDir)).stdout).toContain("./pack.js:my-rule");
    expect(await runCli(["explain", "--config", cfg, "./pack.js:my-rule"], emptyDir))
      .toEqual({ code: 0, stderr: "", stdout: "# my-rule\n\nPlugin documentation body.\n" });
    const plugin = await runCli(["--config", cfg, "--format=json", "explain", "./pack.js:my-rule"], emptyDir);
    expect(plugin).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(plugin.stdout)).toEqual({
      schemaVersion: 1, id: "./pack.js:my-rule", markdown: "# my-rule\n\nPlugin documentation body.\n",
    });
  });

  it("allows two plugins with the same rule name by qualified type and rejects colliding aliases", async () => {
    const dir = await createPluginDir({
      "pack-a.js": pluginPackSource("my-rule", { message: "from a" }),
      "pack-b.js": pluginPackSource("my-rule", { message: "from b" }),
      "dup-a.js": pluginPackSource("my-rule", { aliases: ["shared"] }),
      "dup-b.js": pluginPackSource("my-rule", { aliases: ["shared"] }),
      "x.md": "x\n",
      ".xlinter.yaml": "version: 1\ndiscovery: walk\nplugins: [./pack-a.js, ./pack-b.js]\nrules:\n  a: { type: ./pack-a.js:my-rule }\n  b: { type: ./pack-b.js:my-rule }\n",
      "dup.yaml": "version: 1\ndiscovery: walk\nplugins: [./dup-a.js, ./dup-b.js]\n",
    });

    const ok = await runCli(["--format", "json"], dir);
    expect(ok).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(ok.stdout) as RunResult).findings).toMatchObject([
      { ruleId: "local/a", ruleType: "./pack-a.js:my-rule", message: "from a" },
      { ruleId: "local/b", ruleType: "./pack-b.js:my-rule", message: "from b" },
    ]);

    const dup = await runCli(["--config", "dup.yaml"], dir);
    expect(dup.code).toBe(2);
    expect(dup.stderr).toContain('duplicate rule alias "shared" for "./dup-b.js:my-rule"');
  });

  it("points an unqualified plugin rule name at its qualified types", async () => {
    const dir = await createPluginDir({
      "pack-a.js": pluginPackSource("my-rule"),
      "pack-b.js": pluginPackSource("my-rule"),
      "x.md": "x\n",
      ".xlinter.yaml": "version: 1\ndiscovery: walk\nplugins: [./pack-a.js, ./pack-b.js]\nrules:\n  probe:\n    type: my-rule\n",
    });
    const candidates = '"./pack-a.js:my-rule" or "./pack-b.js:my-rule"';

    for (const args of [[], ["validate-config"]]) {
      const run = await runCli(args, dir);
      expect(run.code, args.join(" ")).toBe(2);
      expect(run.stderr, args.join(" ")).toContain(
        `unknown rule type "my-rule" for instance "local/probe"; plugin rule types are qualified by their plugin specifier: did you mean ${candidates}?`,
      );
    }

    const explained = await runCli(["explain", "my-rule"], dir);
    expect(explained.code).toBe(2);
    expect(explained.stderr).toContain(`unknown rule "my-rule" — did you mean ${candidates}?`);
  });

  it("explains a built-in instance without loading the config's plugins", async () => {
    const dir = await createPluginDir({
      "pack.js": 'throw new Error("boom from plugin");\n',
      ".xlinter.yaml": "version: 1\ndiscovery: walk\nplugins: [./pack.js]\nrules:\n  builtin:\n    type: file-name\n    pattern: '^x'\n  plug:\n    type: ./pack.js:my-rule\n",
    });

    const builtin = await runCli(["explain", "local/builtin"], dir);
    expect(builtin).toMatchObject({ code: 0, stderr: "" });
    expect(builtin.stdout).toContain("type: file-name");

    const mistyped = await runCli(["explain", "local/no-such"], dir);
    expect(mistyped.code).toBe(2);
    expect(mistyped.stderr).toContain('no rule instance "local/no-such"');
    expect(mistyped.stderr).not.toContain("boom from plugin");

    const plugin = await runCli(["explain", "local/plug"], dir);
    expect(plugin.code).toBe(2);
    expect(plugin.stderr).toContain('cannot load plugin "./pack.js": boom from plugin');
  });

  it("explains rule instances whose names contain a colon", async () => {
    const throwingDir = await createPluginDir({
      "pack.js": 'throw new Error("boom from plugin");\n',
      ".xlinter.yaml":
        'version: 1\ndiscovery: walk\nplugins: [./pack.js]\nrules:\n  "check:docs":\n    type: file-name\n    pattern: "^x"\n',
    });
    const builtin = await runCli(["explain", "local/check:docs"], throwingDir);
    expect(builtin).toMatchObject({ code: 0, stderr: "" });
    expect(builtin.stdout).toContain("# local/check:docs");
    expect(builtin.stdout).toContain("type: file-name");

    const pluginDir = await createPluginDir({
      "my-rule.md": "# my-rule\n\nPlugin documentation body.\n",
      "pack.js": pluginPackSource("my-rule", { docFile: "./my-rule.md" }),
      ".xlinter.yaml":
        'version: 1\ndiscovery: walk\nplugins: [./pack.js]\nrules:\n  "plug:docs":\n    type: ./pack.js:my-rule\n',
    });
    const plugin = await runCli(["explain", "local/plug:docs"], pluginDir);
    expect(plugin).toMatchObject({ code: 0, stderr: "" });
    expect(plugin.stdout).toContain("# local/plug:docs");
    expect(plugin.stdout).toContain("type: ./pack.js:my-rule");
    expect(plugin.stdout).toContain("Plugin documentation body.");
  });

  it("reports an unreadable plugin doc page as a config error", async () => {
    const dir = await createPluginDir({
      "pack.js": pluginPackSource("my-rule", { docFile: "./missing.md" }),
      ".xlinter.yaml": "version: 1\ndiscovery: walk\nplugins: [./pack.js]\nrules:\n  plug:\n    type: ./pack.js:my-rule\n",
    });
    const message = `cannot read docs for rule "./pack.js:my-rule" (${path.join(dir, "missing.md")})`;
    for (const id of ["./pack.js:my-rule", "local/plug"]) {
      const explained = await runCli(["explain", id], dir);
      expect(explained, id).toMatchObject({ code: 2, stdout: "" });
      expect(explained.stderr, id).toContain(message);
    }
  });

  it("lists built-ins with no config present and exits 2 when a configured plugin fails to load", async () => {
    const emptyDir = await createPluginDir({});
    const builtins = await runCli(["rules", "--format", "json"], emptyDir);
    expect(builtins).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(builtins.stdout) as { ruleTypes: unknown[] }).ruleTypes)
      .toHaveLength(builtinRules.length);

    const brokenDir = await createPluginDir({ ".xlinter.yaml": "version: 1\ndiscovery: walk\nplugins: [./missing.js]\n" });
    const failed = await runCli(["rules"], brokenDir);
    expect(failed.code).toBe(2);
    expect(failed.stderr).toContain('cannot load plugin "./missing.js"');
  });
});

describe("markdownlint explanations through the built CLI", () => {
  let cwd: string;

  beforeAll(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "xlinter-explain-markdownlint-"));
    fixtureDirs.push(cwd);
  });

  function explain(ref: string) {
    return runCli(["explain", ref, "--config", "missing.yaml"], cwd);
  }

  it("prints the adapter page verbatim without reading a config", async () => {
    const docs = await readFile(path.join(projectRoot, "docs/adapters/markdownlint.md"), "utf8");
    const config = path.join(cwd, "no-alias.yaml");
    await writeFile(config, "version: 1\n");
    const expected = { code: 0, stdout: docs, stderr: "" };
    expect(await runCli(["explain", "markdownlint"], cwd)).toEqual(expected);
    expect(await runCli(["explain", "MarkdownLint", "--config", config], cwd)).toEqual(expected);
    expect(await explain("markdownlint")).toEqual(expected);
  });

  it("reserves the adapter's name for plugin aliases", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-alias-"));
    fixtureDirs.push(dir);
    const config = path.join(dir, ".xlinter.yaml");
    await Promise.all([
      writeFile(config, "version: 1\nplugins: [./pack.mjs]\n"),
      writeFile(path.join(dir, "pack.mjs"), pluginPackSource("plugin-rule", { aliases: ["markdownlint"] })),
    ]);
    const docs = await readFile(path.join(projectRoot, "docs/adapters/markdownlint.md"), "utf8");
    expect(await runCli(["explain", "markdownlint"], dir)).toEqual({ code: 0, stdout: docs, stderr: "" });

    const validated = await runCli(["validate-config"], dir);
    expect(validated).toMatchObject({ code: 2, stdout: "" });
    expect(validated.stderr).toContain(
      'rule alias "markdownlint" for "./pack.mjs:plugin-rule" is reserved for the markdownlint adapter',
    );
  });

  it.each([
    ["a namespace", "namespace: markdownlint\nrules:\n  title:\n", 'namespace "markdownlint" is reserved'],
    ["a full instance ID", "rules:\n  markdownlint/title:\n", 'rule instance "markdownlint/title" uses the "markdownlint/" prefix'],
  ])("rejects %s that would collide with the adapter's rule IDs", async (_label, head, message) => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-namespace-"));
    fixtureDirs.push(dir);
    await writeFile(
      path.join(dir, ".xlinter.yaml"),
      `version: 1\ndiscovery: walk\n${head}    type: file-name\n    pattern: "^[a-z]"\n`,
    );
    for (const args of [["validate-config"], ["."], ["explain", "markdownlint/title"]]) {
      const result = await runCli(args, dir);
      expect(result, args.join(" ")).toMatchObject({ code: 2, stdout: "" });
      // explain sends the adapter's prefix to the adapter without reading the config.
      expect(result.stderr, args.join(" ")).toContain(
        args[0] === "explain" ? 'unknown markdownlint rule "markdownlint/title"' : message,
      );
    }
  });

  it.each([
    ["markdownlint/MD013", "md013"],
    ["markdownlint/line-length", "md013"],
    ["MarkdownLint/FIRST-LINE-H1", "md041"],
  ])("links %s to the pinned canonical rule page", async (ref, canonical) => {
    const { code, stdout, stderr } = await explain(ref);
    const url = `https://github.com/DavidAnson/markdownlint/blob/v${getMarkdownlintVersion()}/doc/${canonical}.md`;
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.split("\n")).toContain(`Upstream documentation: ${url}`);
  });

  it.each(["markdownlint/not-a-rule", "markdownlint/", "markdownlint/headings"])(
    "rejects %s as an unknown rule",
    async (ref) => {
      const { code, stdout, stderr } = await explain(ref);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain(`unknown markdownlint rule "${ref}"`);
      expect(stderr).toContain(
        `https://github.com/DavidAnson/markdownlint/blob/v${getMarkdownlintVersion()}/README.md#rules--aliases`,
      );
    },
  );
});

describe("command selection and JSON through the built CLI", () => {
  it.each(["nodes", "local/doc-names", "markdownlint", "markdownlint/MD001"])(
    "explain %s wraps the same Markdown with options in either order",
    async (id) => {
      const cwd = repo("clean");
      const human = await runCli(["explain", id], cwd);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain(id);
      for (const args of [
        ["--format", "json", "explain", id],
        ["explain", id, "--format=json"],
      ]) {
        const { code, stdout, stderr } = await runCli(args, cwd);
        expect(code).toBe(0);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout)).toEqual({ schemaVersion: 1, id, markdown: human.stdout });
      }
    },
  );

  it("uses the parsed option values and dispatches only on the first positional", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-commands-"));
    fixtureDirs.push(cwd);
    await writeFile(path.join(cwd, "rules"), "version: 1\ndiscovery: walk\n");
    const args = ["--config", "rules", "--format=json"];
    const validate = await runCli([...args, "validate-config"], cwd);
    expect(validate.code).toBe(0);
    expect(JSON.parse(validate.stdout)).toMatchObject({ schemaVersion: 1, valid: true });
    const rules = await runCli([...args, "--check-docs", "rules"], cwd);
    expect(rules.code).toBe(0);
    expect(JSON.parse(rules.stdout)).toHaveProperty("ruleTypes");
    for (const paths of [["--", "rules"], ["./rules"], [".", "rules"]]) {
      const lint = await runCli([...args, ...paths], cwd);
      expect(lint.code).toBe(0);
      expect(JSON.parse(lint.stdout)).toHaveProperty("findings");
    }
  });

  it("keeps a subcommand before -- and its argument after it", async () => {
    const result = await runCli(["--format=json", "explain", "--", "nodes"], repo("clean"));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ schemaVersion: 1, id: "nodes" });
  });

  it("lists the same sorted, root-qualified paths in JSON", async () => {
    const cwd = repo("narrowed-roots");
    const args = ["--list-targets", "--", "one/AGENTS.md"];
    const human = await runCli(args, cwd);
    const json = await runCli(["--format", "json", ...args], cwd);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    const targets = ["one/AGENTS.md", "two/AGENTS.md", "two/CLAUDE.md"];
    expect(human.stdout).toBe(targets.join("\n") + "\n");
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, targets });
  });

  it("returns an empty JSON array when discovery finds no targets", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-empty-"));
    fixtureDirs.push(cwd);
    await writeFile(path.join(cwd, ".xlinter.yaml"), "version: 1\ndiscovery: walk\nignore: [.xlinter.yaml]\n");
    const result = await runCli(["--list-targets", "--format=json"], cwd);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, targets: [] });
  });

  it.each([
    ["--check-docs", ["--check-docs", "explain", "nodes"]],
    ["--list-targets", ["explain", "nodes", "--list-targets"]],
    ["--fail-on", ["--fail-on", "error", "rules"]],
    ["--rules", ["validate-config", "--rules", "local/doc-names"]],
    ["--check-docs", ["--check-docs", "docs"]],
  ])("rejects misplaced %s in %j", async (option, args) => {
    const result = await runCli([...args, "--format=json"], repo("clean"));
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [{ message: expect.stringContaining(option) }],
    });
  });
});

describe("subcommand positional arguments through the built CLI", () => {
  it.each([
    ["rules", [], "nodes"],
    ["explain", ["nodes"], "file-name"],
    ["validate-config", [".xlinter.yaml"], "missing.yaml"],
    ["rules", ["--check-docs", "--"], "--help"],
    ["validate-config", ["missing.yaml"], "extra.yaml"],
  ])("rejects the extra argument in %s %j %s before running the command", async (command, args, extra) => {
    const argv = [command, ...args, extra];
    const message = `unexpected argument "${extra}" for ${command}`;
    const human = await runCli(argv, repo("clean"));
    expect(human).toEqual({ code: 2, stdout: "", stderr: `config error: ${message}\n` });
    const json = await runCli(["--format", "json", ...argv], repo("clean"));
    expect(json.code).toBe(2);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message }] });
  });

  it("quotes the first extra argument on one line", async () => {
    const result = await runCli(["rules", "two\nlines", "another"], repo("clean"));
    expect(result).toEqual({
      code: 2,
      stdout: "",
      stderr: 'config error: unexpected argument "two\\nlines" for rules\n',
    });
  });

  it("keeps a positional config file ahead of --config", async () => {
    const file = path.join(repo("basic"), ".xlinter.yaml");
    const result = await runCli(["validate-config", "--config", "missing.yaml", file], repo("clean"));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(file);
  });

  it("prints help before checking extra arguments", async () => {
    const result = await runCli(["rules", "nodes", "--help"], repo("clean"));
    expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("Usage:"), stderr: "" });
  });
});

describe("invalid command-line arguments through the built CLI", () => {
  const cases: [label: string, args: string[], option: string][] = [
    ["an unknown long option", [".", "--output", "x.json"], "--output"],
    ["an unknown short option", ["-x"], "-x"],
    ["an unknown option on rules", ["rules", "--bogus"], "--bogus"],
    ["an unknown option on explain", ["explain", "file-name", "--bogus"], "--bogus"],
    ["an unknown option on validate-config", ["validate-config", "--bogus"], "--bogus"],
    ["a missing option value", ["--format"], "--format"],
    ["a value on a boolean option", ["--list-targets=yes"], "--list-targets"],
    // Node words this one over three lines.
    ["an option where a value belongs", ["--config", "--rules"], "--config"],
  ];

  for (const [label, args, option] of cases) {
    it(`${label} exits 2 with one line on stderr`, async () => {
      const { code, stdout, stderr } = await runCli(args, repo("clean"));
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/^config error: [^\n]+\n$/);
      expect(stderr).toContain(option);
    });
  }

  it("--format json reports an unknown option in the configErrors envelope", async () => {
    const { code, stdout, stderr } = await runCli(
      ["--format", "json", "--output", "x.json"],
      repo("clean"),
    );
    expect(code).toBe(2);
    expect(stderr).toBe("");
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      configErrors: { message: string }[];
    };
    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.configErrors).toEqual([{ message: expect.stringContaining("--output") }]);
  });
});

describe("the format of an error through the built CLI", () => {
  async function expectEnvelope(args: string[], fixture: string, text: string): Promise<void> {
    const { code, stdout, stderr } = await runCli(args, repo(fixture));
    expect(code).toBe(2);
    expect(stderr).toBe("");
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      configErrors: { message: string }[];
    };
    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.configErrors.map((e) => e.message).join("\n")).toContain(text);
  }

  const sources: [label: string, args: string[], fixture: string, text: string][] = [
    ["a bad config", [], "bad-config", "versionn"],
    ["a value main rejects", ["--fail-on", "never"], "clean", "--fail-on"],
    ["an unknown option", ["--output", "x.json"], "clean", "--output"],
    ["an unknown option on a subcommand", ["rules", "--bogus"], "clean", "--bogus"],
    ["a missing list path", ["--list-targets", "missing"], "clean", "lint path not found"],
    ["an unknown explanation", ["explain", "bogus"], "clean", "unknown rule"],
  ];

  for (const spelling of [["--format", "json"], ["--format=json"]]) {
    for (const [label, args, fixture, text] of sources) {
      it(`${spelling.join(" ")} reports ${label} in the configErrors envelope`, () =>
        expectEnvelope([...args, ...spelling], fixture, text));
    }
  }

  it("the last --format wins when it is json", () =>
    expectEnvelope(["--format", "human", "--format", "json", "--fail-on", "never"], "clean", "--fail-on"));

  const humanCases: [args: string[], text: string][] = [
    [["--config", "json"], "json"],
    [["--config=json"], "json"],
    [["explain", "json"], '"json"'],
    [["json", "--fail-on", "never"], "--fail-on"],
    [["--rules", "json", "--output", "x.json"], "--output"],
    [["--fail-on", "never", "--", "--format", "json"], "--fail-on"],
    // The last --format wins, as it does when the run succeeds.
    [["--format", "json", "--format", "human", "--fail-on", "never"], "--fail-on"],
    // Node reads --format as the value of --config and rejects that as ambiguous, so no
    // --format option was given.
    [["--config", "--format", "json"], "--config"],
  ];

  for (const [args, text] of humanCases) {
    it(`${args.join(" ")} reports one line on stderr`, async () => {
      const { code, stdout, stderr } = await runCli(args, repo("clean"));
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/^config error: [^\n]+\n$/);
      expect(stderr).toContain(text);
    });
  }
});

async function createRuleFixture(rule: Record<string, unknown>, files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-rule-"));
  fixtureDirs.push(dir);
  await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify({
    version: 1,
    discovery: "walk",
    rules: { probe: { targets: { include: Object.keys(files) }, ...rule } },
  }));
  for (const [name, text] of Object.entries(files)) {
    await writeFile(path.join(dir, name), text);
  }
  return dir;
}

/** Exercise policy findings through the real CLI and its exit-code contract. */
async function lintRuleFixture(rule: Record<string, unknown>, files: Record<string, string>) {
  const dir = await createRuleFixture(rule, files);
  const result = await runCli(["--format", "json"], dir);
  return { ...result, envelope: JSON.parse(result.stdout) as RunResult };
}

describe("review regressions through the built CLI", () => {
  it("forbidden-tokens escapes controls in human excerpts and keeps the decoded JSON value", async () => {
    const dir = await createRuleFixture(
      { type: "forbidden-tokens", parse: "json", select: "$", tokens: ["obsolete="] },
      { "note.json": JSON.stringify({ note: "obsolete=1\rtext\tmore" }) },
    );
    const human = await runCli([], dir);
    expect(human.code).toBe(1);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain('found: {"note":"obsolete=1\\rtext\\tmore"}');
    expect(human.stdout).not.toMatch(/[\r\t]/);

    const json = await runCli(["--format", "json"], dir);
    expect(json.code).toBe(1);
    expect((JSON.parse(json.stdout) as RunResult).findings).toMatchObject([
      { found: '{"note":"obsolete=1\rtext\tmore"}' },
    ]);
  });

  for (const type of ["nodes", "node-table"]) {
    for (const severity of ["warn", "note"]) {
      it(`${type}: malformed embedded YAML is an error at severity ${severity} and later targets still run`, async () => {
        const checks = type === "nodes"
          ? { select: "$", assert: [{ path: "$.port", eq: 80, required: true }] }
          : { select: "$.services[*]", key: "$.name", rows: { web: { port: { eq: 80 } } } };
        const later = type === "nodes"
          ? "values: |\n  port: 81\n"
          : "values: |\n  services:\n    - name: web\n      port: 81\n";
        const { code, stderr, envelope } = await lintRuleFixture({
          type, severity, parse: "yaml", decode: { path: "$.values", as: "yaml" }, ...checks,
        }, { "a-broken.yaml": "values: |\n  port: [bad\n", "b-later.yaml": later });
        expect(stderr).toBe("");
        expect(code).toBe(1);
        expect(envelope.failed).toBe(true);
        expect(envelope.findings).toHaveLength(2);
        expect(envelope.findings).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: "parse-error", severity: "error", ruleType: type,
            message: expect.stringContaining("cannot parse embedded yaml at $.values"),
            remediation: expect.stringContaining("syntax"),
            locator: expect.objectContaining({ file: "a-broken.yaml" }),
          }),
          expect.objectContaining({
            kind: "mismatch", severity, ruleType: type,
            message: expect.stringContaining("has the wrong value"),
            locator: expect.objectContaining({ file: "b-later.yaml", embeddedIn: "$.values" }),
          }),
        ]));
      });
    }
  }

  for (const [label, eol] of [["LF", "\n"], ["CRLF", "\r\n"]] as const) {
    it(`${label}: requireMatch accepts a full matching line and rejects a near miss`, async () => {
      const rule = { type: "text", requireMatch: ["^enabled=true$"] };
      const present = await lintRuleFixture(rule, { "settings.txt": ["intro", "enabled=true", "tail", ""].join(eol) });
      expect(present.code).toBe(0);
      expect(present.envelope.findings).toEqual([]);
      const missing = await lintRuleFixture(rule, { "settings.txt": `enabled=true-extra${eol}` });
      expect(missing.code).toBe(1);
      expect(missing.envelope.findings).toMatchObject([{
        kind: "absence", message: "no line matches required pattern /^enabled=true$/",
      }]);
    });

    it(`${label}: forbidMatch rejects a full matching line and accepts a near miss`, async () => {
      const rule = { type: "text", forbidMatch: ["^enabled=true$"] };
      const forbidden = await lintRuleFixture(rule, { "settings.txt": ["intro", "enabled=true", "tail", ""].join(eol) });
      expect(forbidden.code).toBe(1);
      expect(forbidden.envelope.findings).toMatchObject([{
        kind: "forbidden", locator: { file: "settings.txt", line: 2 },
        message: "line matches forbidden pattern /^enabled=true$/", found: "enabled=true",
      }]);
      const allowed = await lintRuleFixture(rule, { "settings.txt": `enabled=true-extra${eol}` });
      expect(allowed.code).toBe(0);
      expect(allowed.envelope.findings).toEqual([]);
    });
  }
});

describe("locale-independent CLI ordering", () => {
  const locales = ["en_US.UTF-8", "da_DK.UTF-8"];
  // The accented name has no decomposed form, so it also works on filesystems that normalize names.
  const files = ["aa.md", "b.md", "z.md", "ø.md"];
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-order-"));
    fixtureDirs.push(dir);
    const rule = { type: "text", targets: { include: ["*.md"] }, forbidMatch: ["^marker$"] };
    await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      ignore: [".xlinter.yaml"],
      rules: { z: rule, aa: rule },
    }));
    await Promise.all(files.map((file) => writeFile(path.join(dir, file), "marker\n")));
  });

  it.each(locales)("sorts listed targets under %s", async (locale) => {
    const result = await runCli(["--list-targets"], dir, [], { ...process.env, LC_ALL: locale });
    expect(result).toEqual({ code: 0, stderr: "", stdout: `${files.join("\n")}\n` });
  });

  it.each(locales)("sorts JSON findings under %s", async (locale) => {
    const { code, stdout, stderr } = await runCli(["--format", "json"], dir, [], {
      ...process.env,
      LC_ALL: locale,
    });
    expect(stderr).toBe("");
    expect(code).toBe(1);
    const { findings } = JSON.parse(stdout) as RunResult;
    expect(findings.map(({ locator, ruleId }) => [locator.file, locator.line, ruleId])).toEqual(
      files.flatMap((file) => [[file, 1, "local/aa"], [file, 1, "local/z"]]),
    );
  });
});

describe("lint paths through the built CLI", () => {
  const missingPaths: [label: string, arg: string][] = [
    ["a path that does not exist", "no-such-path"],
    ["a missing file in an existing directory", "docs/no-such-file.md"],
    ["a path below a file", "docs/alpha.md/below"],
    ["a glob, which is taken as a literal path", "docs/*.md"],
  ];

  for (const [label, arg] of missingPaths) {
    it(`${label} exits 2 with one line on stderr`, async () => {
      const { code, stdout, stderr } = await runCli([arg], repo("clean"));
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/^config error: lint path not found: [^\n]+\n$/);
      expect(stderr).toContain(arg);
    });
  }

  // Before lint paths had to exist, this run exited 1 on this repository's config, with an
  // index-completeness finding unrelated to the typo.
  for (const [label, cwd] of [
    ["a config whose rules can all be n/a", repo("clean")],
    ["this repository's own config", projectRoot],
  ] as const) {
    it(`a mistyped subcommand on ${label} exits 2 and names the argument`, async () => {
      const { code, stdout, stderr } = await runCli(["valdiate-config"], cwd);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/^config error: lint path not found: valdiate-config \([^\n]+\)\n$/);
    });
  }

  it("a path on this repository's own config reports nothing outside it", async () => {
    // The README's `git diff` command passes changed files like this one.
    const { code, stdout, stderr } = await runCli(["README.md"], projectRoot);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("n/a: xlinter/rule-doc-index (no targets in the lint paths)");
  });

  it("reports a missing path ahead of a broken config", async () => {
    const { code, stderr } = await runCli(["no-such-path"], repo("bad-config"));
    expect(code).toBe(2);
    expect(stderr).toMatch(/^config error: lint path not found: no-such-path \([^\n]+\)\n$/);
  });

  it("reports every missing path and does not lint the ones that exist", async () => {
    const { code, stdout, stderr } = await runCli(["no-such-a", "docs", "no-such-b"], repo("clean"));
    expect(code).toBe(2);
    expect(stdout).toBe("");
    const lines = stderr.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("lint path not found: no-such-a");
    expect(lines[1]).toContain("lint path not found: no-such-b");
  });

  it("--format json reports a missing path in the configErrors envelope", async () => {
    const { code, stdout, stderr } = await runCli(["no-such-path", "--format", "json"], repo("clean"));
    expect(code).toBe(2);
    expect(stderr).toBe("");
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      configErrors: { message: string }[];
    };
    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.configErrors).toEqual([
      { message: expect.stringContaining("lint path not found: no-such-path") },
    ]);
  });

  it("--list-targets reports a missing path instead of listing targets", async () => {
    const { code, stdout, stderr } = await runCli(["no-such-path", "--list-targets"], repo("clean"));
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("lint path not found: no-such-path");
  });

  it("help explains that --list-targets validates paths without narrowing discovery", async () => {
    const { code, stdout } = await runCli(["--help"], repo("clean"));
    expect(code).toBe(0);
    expect(stdout).toMatch(/--list-targets\s+.*all discovered targets/);
    expect(stdout).toContain("Paths must exist but do not filter the list");
  });

  it.each(["docs/alpha.md", "docs", "../basic"])(
    "--list-targets keeps the full list for existing path %s",
    async (arg) => {
      await expect(runCli([arg, "--list-targets"], repo("clean"))).resolves.toEqual({
        code: 0, stdout: "docs/alpha.md\ndocs/beta.md\n", stderr: "",
      });
    },
  );

  it("--list-targets keeps other roots and ignores the rule filter", async () => {
    const args = ["--list-targets", "--rules", "unknown", "one/AGENTS.md"];
    await expect(runCli(args, repo("narrowed-roots"))).resolves.toEqual({
      code: 0, stdout: "one/AGENTS.md\ntwo/AGENTS.md\ntwo/CLAUDE.md\n", stderr: "",
    });
  });

  it("a path that exists but matches no target stays a normal n/a run", async () => {
    // repos/basic exists, but it is outside the root of repos/clean.
    const human = await runCli(["../basic"], repo("clean"));
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("PASS: 2 rule instance(s) — 0 pass, 2 n/a");

    const json = await runCli(["../basic", "--format", "json"], repo("clean"));
    expect(json.code).toBe(0);
    const envelope = JSON.parse(json.stdout) as RunResult;
    expect(envelope.instances).toHaveLength(2);
    for (const instance of envelope.instances) {
      expect(instance).toMatchObject({ outcome: "na", targetsMatched: 0 });
    }
  });

  for (const [label, arg, matched] of [
    ["an existing directory", "docs", 2],
    ["an existing file", "docs/alpha.md", 1],
  ] as const) {
    it(`${label} still narrows the run`, async () => {
      const { code, stdout } = await runCli([arg, "--format", "json"], repo("clean"));
      expect(code).toBe(0);
      const envelope = JSON.parse(stdout) as RunResult;
      expect(envelope.instances.find((i) => i.ruleId === "local/doc-names")).toMatchObject({
        outcome: "pass",
        targetsMatched: matched,
      });
    });
  }

  it("a dangling symlink exists: it is a target, not a missing path", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-paths-"));
    fixtureDirs.push(dir);
    await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      rules: { probe: { type: "file-name", targets: { include: ["dangling"] }, pattern: ".*" } },
    }));
    await symlink("no-such-target", path.join(dir, "dangling"));
    const { code, stdout, stderr } = await runCli(["dangling", "--format", "json"], dir);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const envelope = JSON.parse(stdout) as RunResult;
    expect(envelope.instances).toMatchObject([{ targetsMatched: 1 }]);
  });

  it("canonicalizes symlinked directory arguments on the CLI", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "xlinter-cli-symlink-"));
    fixtureDirs.push(base);
    const realDir = path.join(base, "real");
    const linkDir = path.join(base, "link");
    await mkdir(realDir);
    await writeFile(path.join(realDir, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      ignore: [".xlinter.yaml"],
      rules: {
        names: {
          type: "file-name",
          onEmpty: "error",
          targets: { include: ["*.md"] },
          pattern: "^[a-z-]+\\.md$",
        },
      },
    }));
    await writeFile(path.join(realDir, "BAD.md"), "# bad\n");
    await symlink(realDir, linkDir);

    const { code, stdout, stderr } = await runCli(
      [linkDir, "--config", path.join(linkDir, ".xlinter.yaml"), "--format", "json"],
      base,
    );
    expect(stderr).toBe("");
    expect(code).toBe(1);
    const envelope = JSON.parse(stdout) as RunResult;
    expect(envelope.findings).toEqual([
      expect.objectContaining({ ruleId: "local/names", locator: { file: "BAD.md" } }),
    ]);
  });

  it("narrows to files and directories beneath a configured symlink root", async () => {
    const fixture = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-cli-symlink-root-")));
    fixtureDirs.push(fixture);
    const cwd = path.join(fixture, "workspace");
    await mkdir(path.join(cwd, "real", "sub"), { recursive: true });
    await mkdir(path.join(cwd, "real", "sub-extra"));
    await symlink("real", path.join(cwd, "linked"));
    await symlink("workspace", path.join(fixture, "parent-alias"));
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      roots: [{ path: "linked" }],
      rules: {
        names: { type: "file-name", targets: { include: ["*.md"] }, pattern: "^[a-z-]+\\.md$" },
      },
    }));
    await writeFile(path.join(cwd, "real", "sub", "BAD.md"), "# bad\n");
    await writeFile(path.join(cwd, "real", "sub", "good.md"), "# good\n");
    await writeFile(path.join(cwd, "real", "sub-extra", "OTHER.md"), "# other\n");

    const cases = [
      { arg: "linked", code: 1, targetsMatched: 3, files: ["sub-extra/OTHER.md", "sub/BAD.md"] },
      { arg: "linked/sub", code: 1, targetsMatched: 2, files: ["sub/BAD.md"] },
      { arg: "linked/sub/BAD.md", code: 1, targetsMatched: 1, files: ["sub/BAD.md"] },
      { arg: "../parent-alias/linked/sub", code: 1, targetsMatched: 2, files: ["sub/BAD.md"] },
      { arg: "../parent-alias/linked/sub/BAD.md", code: 1, targetsMatched: 1, files: ["sub/BAD.md"] },
      { arg: "linked/sub/good.md", code: 0, targetsMatched: 1, files: [] },
    ];
    const actual = await Promise.all(cases.map(async ({ arg }) => {
      const { code, stdout, stderr } = await runCli([arg, "--format", "json"], cwd);
      expect(stderr).toBe("");
      const result = JSON.parse(stdout) as RunResult;
      return {
        arg,
        code,
        targetsMatched: result.instances[0]?.targetsMatched,
        files: result.findings.map((finding) => finding.locator.file),
      };
    }));
    expect(actual).toEqual(cases);
  });
});

describe("multi-root CLI output", () => {
  it.each([
    { roots: undefined, expected: ["./z.md", "a.md", "foo!", "foo/"] },
    { roots: [{ path: "docs" }], expected: ["a.md", "foo!", "foo/", "./z.md"] },
    { roots: [{ path: "." }, { path: "docs" }], expected: ["a.md", "foo!", "foo/", "./z.md"] },
  ])("orders run-level exemption findings with roots $roots", async ({ roots, expected }) => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-audit-order-"));
    fixtureDirs.push(cwd);
    await mkdir(path.join(cwd, "docs"));
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      roots,
      exemptions: ["./z.md", "a.md", "foo/", "foo!"].map((file) => ({
        rule: "local/old",
        file,
        reason: "stale",
      })),
    }));

    const [json, human] = await Promise.all([runCli(["--format", "json"], cwd), runCli([], cwd)]);
    expect(json.code).toBe(1);
    expect(human.code).toBe(1);
    const result = JSON.parse(json.stdout) as RunResult;
    expect(result.findings.map((f) => f.locator.file)).toEqual(expected);
    for (const finding of result.findings) expect(finding).not.toHaveProperty("root");
    expect(human.stdout.split("\n").filter((line) => line.includes(": [error]"))).toEqual(
      expected.map((file) => expect.stringContaining(`${file}: [error] local/old`)),
    );
  });

  it("normalizes a single non-'.' root in JSON, human output, and --list-targets", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-single-root-"));
    fixtureDirs.push(cwd);
    await mkdir(path.join(cwd, "docs"));
    await writeFile(path.join(cwd, "docs", "Bad_X.md"), "# Bad\n");
    await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
      version: 1,
      discovery: "walk",
      roots: [{ path: "./docs/" }],
      rules: { names: { type: "file-name", pattern: "^[a-z-]+\\.md$" } },
    }));

    const [json, human, listed] = await Promise.all([
      runCli(["--format", "json"], cwd),
      runCli([], cwd),
      runCli(["--list-targets"], cwd),
    ]);
    expect(json.code).toBe(1);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      findings: [{ root: "docs", locator: { file: "Bad_X.md" } }],
      instances: [{ ruleId: "local/names", root: "docs", outcome: "error" }],
    });
    expect(human.code).toBe(1);
    expect(human.stdout).toContain("docs/Bad_X.md: [error] local/names");
    expect(listed).toEqual({ code: 0, stderr: "", stdout: "docs/Bad_X.md\n" });
  });

  it("identifies roots across JSON, human output, and --list-targets in multi-root configs", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-multi-root-"));
    fixtureDirs.push(cwd);
    await Promise.all([
      mkdir(path.join(cwd, "b")),
      mkdir(path.join(cwd, "a")),
      mkdir(path.join(cwd, "empty")),
    ]);
    await Promise.all([
      writeFile(path.join(cwd, "b", "Bad_B.md"), "# B\n"),
      writeFile(path.join(cwd, "b", "AGENTS.md"), "# B agents\n"),
      writeFile(path.join(cwd, "a", "z.md"), "# Z\n"),
      writeFile(path.join(cwd, "a", "Bad_A.md"), "# A\n"),
      writeFile(path.join(cwd, "a", "AGENTS.md"), "# A agents\n"),
      writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
        version: 1,
        discovery: "walk",
        roots: [{ path: "./b/" }, { path: "a" }, { path: "empty" }],
        rules: {
          names: {
            type: "file-name",
            onEmpty: "error",
            targets: { include: ["*.md"], exclude: ["AGENTS.md"] },
            pattern: "^[a-z-]+\\.md$",
          },
          pairing: {
            type: "file-pairing",
            targets: { include: ["AGENTS.md", "CLAUDE.md"] },
            left: "AGENTS.md",
            right: "CLAUDE.md",
          },
          "missing/off-rule": "off",
        },
        exemptions: [
          { rule: "local/pairing", file: "AGENTS.md", reason: "migration" },
          { rule: "local/pairing", file: "stale.md", reason: "leftover" },
        ],
      })),
    ]);

    const [json, human, listed] = await Promise.all([
      runCli(["--format", "json"], cwd),
      runCli([], cwd),
      runCli(["--list-targets"], cwd),
    ]);

    expect(json.code).toBe(1);
    expect(json.stderr).toBe("");
    const result = JSON.parse(json.stdout) as RunResult;
    expect(result.schemaVersion).toBe(1);
    expect(result.findings.map((f) => [f.root, f.locator.file, f.ruleId])).toEqual([
      ["a", "Bad_A.md", "local/names"],
      ["b", "Bad_B.md", "local/names"],
      ["empty", ".", "local/names"],
      [undefined, "stale.md", "local/pairing"],
    ]);
    expect(result.findings.at(-1)).not.toHaveProperty("root");
    expect(result.notes).toEqual([
      expect.objectContaining({ ruleId: "missing/off-rule" }),
      expect.objectContaining({ ruleId: "local/pairing", root: "b", locator: { file: "AGENTS.md" } }),
      expect.objectContaining({ ruleId: "local/pairing", root: "a", locator: { file: "AGENTS.md" } }),
    ]);
    expect(result.notes[0]).not.toHaveProperty("root");
    expect(result.instances.map((i) => [i.ruleId, i.root, i.outcome])).toEqual([
      ["local/names", "b", "error"],
      ["local/names", "a", "error"],
      ["local/names", "empty", "error"],
      ["local/pairing", "b", "pass"],
      ["local/pairing", "a", "pass"],
      ["local/pairing", "empty", "na"],
    ]);

    expect(human.code).toBe(1);
    expect(human.stdout).toContain("a/Bad_A.md: [error] local/names");
    expect(human.stdout).toContain("b/Bad_B.md: [error] local/names");
    expect(human.stdout).toContain("empty: [error] local/names — no targets matched");
    expect(human.stdout).toContain('NOTE: unmatched "off" for rule instance "missing/off-rule"');
    expect(human.stdout).toContain("NOTE: [b] exempted: AGENTS.md has no sibling CLAUDE.md (migration)");
    expect(human.stdout).toContain("NOTE: [a] exempted: AGENTS.md has no sibling CLAUDE.md (migration)");
    expect(human.stdout).toContain("n/a: local/pairing [empty] (no targets matched)");

    expect(listed).toEqual({
      code: 0,
      stderr: "",
      stdout: "a/AGENTS.md\na/Bad_A.md\na/z.md\nb/AGENTS.md\nb/Bad_B.md\n",
    });
  });
});
