import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { RunResult } from "../../src/index.js";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const fixtureDirs: string[] = [];

afterAll(async () => {
  for (const dir of fixtureDirs) await rm(dir, { recursive: true, force: true });
});

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Spawn the built CLI; a non-zero exit is a result, never a test crash. */
function runCli(args: string[], cwd: string, nodeArgs: string[] = []): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [...nodeArgs, cliPath, ...args],
      { cwd, timeout: 20_000 },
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

/** Write `files` (relative path -> content) into a fresh directory outside xlinter's install. */
async function createProject(
  files: Record<string, string>,
  prefix = "xlinter-plugin-",
): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  fixtureDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

/** A plain ESM rule pack (no xlinter import) whose only rule, `my-rule`, reports `message`. */
const pack = (message: string): string => `
import { fileURLToPath } from "node:url";

export const rules = [{
  type: "my-rule",
  meta: {
    summary: "Reports one finding",
    docsFile: fileURLToPath(new URL("./my-rule.md", import.meta.url)),
    defaultSeverity: "error",
    remediation: "Remove the instance.",
    onUnobservable: "error",
    optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
  },
  check(ctx) {
    ctx.report({ kind: "other", message: ${JSON.stringify(message)}, locator: { file: "." } });
  },
}];
`;

/** The files of an `acme-rules` package installed in `<dir>/node_modules`. */
function acmeRules(dir: string, message: string): Record<string, string> {
  const root = `${dir}/node_modules/acme-rules`;
  return {
    [`${root}/package.json`]: JSON.stringify({
      name: "acme-rules",
      version: "1.0.0",
      type: "module",
      exports: "./index.js",
    }),
    [`${root}/index.js`]: pack(message),
    [`${root}/my-rule.md`]: "# my-rule\n\nPackaged rule page.\n",
  };
}

const config = (...lines: string[]): string =>
  ["version: 1", "discovery: walk", "ignore: [.xlinter.yaml, node_modules]", ...lines, ""].join("\n");

const USES_ACME_RULES = [
  "plugins: [acme-rules]",
  "rules:",
  "  probe:",
  "    type: acme-rules:my-rule",
];

describe("linked entry config", () => {
  it.each(["discovered", "explicit"])("lints beside the %s link and loads dependencies beside the source", async (mode) => {
    const dir = await createProject({
      "shared/base.yaml": config(
        "extends: [./parent.yaml]",
        "plugins: [./pack.mjs]",
        "rules:",
        "  probe: { type: './pack.mjs:my-rule', severity: warn }",
      ),
      "shared/pack.mjs": pack("shared plugin"),
      "shared/parent.yaml": config(
        "rules:",
        "  heading:",
        "    type: first-heading",
        "    targets: { include: ['*.md'] }",
        "    pattern: '^A$'",
      ),
      "shared/good.md": "# A\n",
      "app/bad.md": "# B\n",
      "app/parent.yaml": "version: 1\nignore: ['*.md']\n",
    });
    const app = path.join(dir, "app");
    const entry = path.join(app, ".xlinter.yaml");
    await symlink("../shared/base.yaml", entry);
    const cwd = mode === "discovered" ? app : dir;
    const at = mode === "discovered" ? [] : ["--config", "app/.xlinter.yaml"];
    const selected = mode === "discovered" ? "bad.md" : "app/bad.md";

    const valid = await runCli(["validate-config", ...at, "--format", "json"], cwd);
    expect(valid.code, valid.stderr).toBe(0);
    expect(JSON.parse(valid.stdout)).toMatchObject({
      valid: true, file: path.join(dir, "shared/base.yaml"), instances: ["local/heading", "local/probe"],
    });
    const listed = await runCli(["--list-targets", ...at], cwd);
    expect(listed).toEqual({ code: 0, stdout: "bad.md\nparent.yaml\n", stderr: "" });
    for (const paths of [[], [selected]]) {
      const lint = await runCli([...at, ...paths, "--format", "json"], cwd);
      expect(lint.code, lint.stderr).toBe(1);
      expect(JSON.parse(lint.stdout).findings).toMatchObject([
        { ruleId: "local/probe", severity: "warn", message: "shared plugin" },
        { ruleId: "local/heading", locator: { file: "bad.md", line: 1 } },
      ]);
    }
    const physical = await runCli(["--config", "../shared/base.yaml"], app);
    expect(physical.code, physical.stderr).toBe(0);
    expect(physical.stdout).toContain("1 pass");
  });
});

describe("package specifiers in plugins", () => {
  it.each(["xlinter-plugin-", "xlinter plugin "])(
    "loads a package installed next to the config (directory prefix %j)",
    async (prefix) => {
      const dir = await createProject(
        {
          "config/.xlinter.yaml": config(...USES_ACME_RULES),
          ...acmeRules("config", "next to the config"),
        },
        prefix,
      );
      const { code, stdout } = await runCli(
        ["--config", "config/.xlinter.yaml", "--format", "json"],
        dir,
      );
      expect(code).toBe(1);
      expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
        { ruleId: "local/probe", ruleType: "acme-rules:my-rule", message: "next to the config" },
      ]);
    },
  );

  it("resolves the same package in rules, explain, and validate-config", async () => {
    const dir = await createProject({
      "config/.xlinter.yaml": config(...USES_ACME_RULES),
      ...acmeRules("config", "next to the config"),
    });
    const at = ["--config", "config/.xlinter.yaml"];
    const rules = await runCli(["rules", ...at], dir);
    expect(rules).toMatchObject({ code: 0, stdout: expect.stringContaining("acme-rules:my-rule") });
    const type = await runCli(["explain", "acme-rules:my-rule", ...at], dir);
    expect(type).toMatchObject({ code: 0, stdout: expect.stringContaining("Packaged rule page.") });
    const instance = await runCli(["explain", "local/probe", ...at], dir);
    expect(instance).toMatchObject({ code: 0, stdout: expect.stringContaining("acme-rules:my-rule") });
    expect(await runCli(["validate-config", ...at], dir)).toMatchObject({ code: 0 });
  });

  it("resolves from the extended config that declares the plugin, not from the entry config", async () => {
    const dir = await createProject({
      "shared/base.yaml": config(...USES_ACME_RULES),
      ...acmeRules("shared", "next to the shared config"),
      "consumer/.xlinter.yaml": config("extends: [../shared/base.yaml]"),
      ...acmeRules("consumer", "next to the entry config"),
    });
    const { code, stdout } = await runCli(["--format", "json"], path.join(dir, "consumer"));
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
      { ruleType: "acme-rules:my-rule", message: "next to the shared config" },
    ]);
  });

  it("resolves a plugin that only the declaring preset package has installed", async () => {
    const preset = "node_modules/@acme/preset";
    const dir = await createProject({
      ".xlinter.yaml": config('extends: ["@acme/preset"]'),
      [`${preset}/package.json`]: JSON.stringify({
        name: "@acme/preset",
        version: "1.0.0",
        exports: { "./xlinter.yaml": "./xlinter.yaml" },
      }),
      [`${preset}/xlinter.yaml`]: config(...USES_ACME_RULES),
      ...acmeRules(preset, "nested in the preset"),
    });
    const { code, stdout } = await runCli(["--format", "json"], dir);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([
      { ruleType: "acme-rules:my-rule", message: "nested in the preset" },
    ]);
  });

  it("registers one installed copy once when two configs declare it", async () => {
    const dir = await createProject({
      "presets/base.yaml": config("plugins: [acme-rules]"),
      ".xlinter.yaml": config("extends: [./presets/base.yaml]", ...USES_ACME_RULES),
      ...acmeRules(".", "shared copy"),
    });
    const { code, stdout } = await runCli(["--format", "json"], dir);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([{ message: "shared copy" }]);
  });

  it("rejects separate copies that define the same rule type", async () => {
    const dir = await createProject({
      "shared/base.yaml": config("plugins: [acme-rules]"),
      ...acmeRules("shared", "next to the shared config"),
      "consumer/.xlinter.yaml": config("extends: [../shared/base.yaml]", "plugins: [acme-rules]"),
      ...acmeRules("consumer", "next to the entry config"),
    });
    const { code, stdout } = await runCli(["--format", "json"], path.join(dir, "consumer"));
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      configErrors: [{
        message: `duplicate rule type "acme-rules:my-rule" (first registered by ${path.join(dir, "shared", "base.yaml")})`,
        file: path.join(dir, "consumer", ".xlinter.yaml"),
      }],
    });
  });

  it("names the specifier and the declaring config when a package is missing", async () => {
    const dir = await createProject({
      "shared/base.yaml": config("plugins: [acme-rules]"),
      "consumer/.xlinter.yaml": config("extends: [../shared/base.yaml]"),
      ...acmeRules("consumer", "next to the entry config"),
    });
    const declaring = path.join(dir, "shared", "base.yaml");
    const { code, stdout } = await runCli(["--format", "json"], path.join(dir, "consumer"));
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      configErrors: [{
        message:
          'cannot resolve plugin "acme-rules" from the config that declares it: ' +
          `Cannot find package 'acme-rules' imported from ${declaring}`,
        file: declaring,
      }],
    });
  });

  it("does not fall back to a package that only xlinter has installed", async () => {
    const dir = await createProject({ ".xlinter.yaml": config("plugins: [zod]") });
    const { code, stderr } = await runCli([], dir);
    expect(code).toBe(2);
    expect(stderr).toContain('cannot resolve plugin "zod" from the config that declares it');
  });

  it("does not consult Node --conditions for a plugin export", async () => {
    const root = "node_modules/acme-rules";
    const dir = await createProject({
      ".xlinter.yaml": config(...USES_ACME_RULES),
      ...acmeRules(".", "import export"),
      [`${root}/package.json`]: JSON.stringify({
        name: "acme-rules",
        version: "1.0.0",
        type: "module",
        exports: { "xlinter-test": "./custom.js", import: "./index.js" },
      }),
      [`${root}/custom.js`]: pack("custom export"),
    });
    const { code, stdout } = await runCli(["--format", "json"], dir, ["--conditions=xlinter-test"]);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([{ message: "import export" }]);
  });

  it("still loads a file URL", async () => {
    const dir = await createProject({ "pack.mjs": pack("file URL") });
    const url = pathToFileURL(path.join(dir, "pack.mjs")).href;
    await writeFile(
      path.join(dir, ".xlinter.yaml"),
      config(`plugins: ["${url}"]`, "rules:", "  probe:", `    type: "${url}:my-rule"`),
    );
    const { code, stdout } = await runCli(["--format", "json"], dir);
    expect(code).toBe(1);
    expect((JSON.parse(stdout) as RunResult).findings).toMatchObject([{ message: "file URL" }]);
  });

  it("reports malformed plugin rule metadata as exit 2 across lint, validate-config, and rules", async () => {
    const dir = await createProject({
      "bad.mjs": `export const rules = [{ type: "broken", meta: { summary: "Broken" }, check() {} }];\n`,
      ".xlinter.yaml": config(
        "plugins: [./bad.mjs]",
        "rules:",
        "  probe:",
        "    type: ./bad.mjs:broken",
      ),
    });
    const configFile = path.join(dir, ".xlinter.yaml");
    for (const args of [
      ["--format", "json"],
      ["validate-config", "--format", "json"],
      ["rules", "--format", "json"],
    ]) {
      const { code, stdout, stderr } = await runCli(args, dir);
      expect(code, args.join(" ")).toBe(2);
      expect(stderr, args.join(" ")).toBe("");
      expect(JSON.parse(stdout), args.join(" ")).toMatchObject({
        configErrors: expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining("./bad.mjs"),
            file: configFile,
          }),
        ]),
      });
    }
  });

  it("rejects plugin aliases with a reserved adapter prefix as exit 2", async () => {
    const dir = await createProject({
      "pack.mjs": `export const rules = [{
        type: "my-rule",
        meta: {
          summary: "Test",
          docsFile: "/dev/null",
          defaultSeverity: "warn",
          remediation: "Fix.",
          onUnobservable: "error",
          aliases: ["markdownlint/custom"],
          optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        },
        check() {},
      }];\n`,
      ".xlinter.yaml": config(
        "plugins: [./pack.mjs]",
        "rules:",
        "  probe:",
        "    type: ./pack.mjs:my-rule",
      ),
    });
    const configFile = path.join(dir, ".xlinter.yaml");
    const { code, stdout, stderr } = await runCli(["validate-config", "--format", "json"], dir);
    expect(code).toBe(2);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({
      configErrors: [{
        message: 'rule alias "markdownlint/custom" for "./pack.mjs:my-rule" is reserved for the markdownlint adapter — choose another alias',
        file: configFile,
      }],
    });
  });
});
