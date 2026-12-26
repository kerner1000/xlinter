import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { discoverConfigFile, loadConfig, satisfies } from "../../src/config/extends.js";
import { lintProject } from "../../src/index.js";

/** Promises of docs/config-and-cli.md about config files and the targets they select. */

const ENGINE_VERSION = "0.1.0";
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-config-reference-")));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

const load = (dir: string) => loadConfig(path.join(dir, ".xlinter.yaml"), ENGINE_VERSION);

describe("config file search", () => {
  it("prefers .xlinter.yaml to .xlinter.yml in one directory", async () => {
    const dir = await project({ ".xlinter.yaml": "", ".xlinter.yml": "" });
    expect(discoverConfigFile(dir)).toBe(path.join(dir, ".xlinter.yaml"));
  });

  it("checks the Git root and stops there", async () => {
    const dir = await project({
      ".xlinter.yaml": "",
      "with-config/.git/HEAD": "", "with-config/.xlinter.yml": "", "with-config/docs/a.md": "",
      "without-config/.git/HEAD": "", "without-config/docs/a.md": "",
    });
    expect(discoverConfigFile(path.join(dir, "with-config/docs")))
      .toBe(path.join(dir, "with-config/.xlinter.yml"));
    expect(discoverConfigFile(path.join(dir, "without-config/docs"))).toBeUndefined();
  });
});

it("includes the named version in a <= engine range", () => {
  expect(satisfies("0.4.0", "<=0.4.0")).toBe(true);
  expect(satisfies("0.4.1", "<=0.4.0")).toBe(false);
});

describe("presets", () => {
  it.each(["import", "node", "default"])("resolves a package's %s export condition", async (condition) => {
    const dir = await project({
      ".xlinter.yaml": 'version: 1\nextends: ["@acme/preset"]\n',
      "node_modules/@acme/preset/package.json": JSON.stringify({
        name: "@acme/preset",
        exports: { "./xlinter.yaml": { browser: "./other.yaml", [condition]: "./preset.yaml" } },
      }),
      "node_modules/@acme/preset/preset.yaml": "version: 1\nignore: [generated]\n",
    });
    expect((await load(dir)).ignore).toEqual(["generated"]);
  });

  it("retains inherited includes and options when an override changes only severity and excludes", async () => {
    const dir = await project({
      "shared.yaml": `
version: 1
namespace: shared
rules:
  doc-heading:
    type: first-heading
    pattern: "^A"
    targets: { include: ["docs/**"], exclude: ["docs/old/**"] }
`,
      ".xlinter.yaml": `
version: 1
extends: [./shared.yaml]
rules:
  shared/doc-heading: { severity: warn, targets: { exclude: ["docs/drafts/**"] } }
`,
    });
    expect((await load(dir)).rules.get("shared/doc-heading")).toMatchObject({
      severity: "warn",
      include: ["docs/**"],
      exclude: ["docs/drafts/**"],
      params: { pattern: "^A" },
    });
  });
});

it.each([
  ["missing", ""],
  ["empty", 'reason: ""'],
])("rejects an exemption whose reason is %s", async (_name, reason) => {
  const dir = await project({
    ".xlinter.yaml": `version: 1\nexemptions: [{ rule: local/a, file: a.md, ${reason} }]\n`,
  });
  await expect(load(dir)).rejects.toMatchObject({ details: [{ path: "exemptions.0.reason" }] });
});

describe("targets", () => {
  /** The files a rule that rejects every file name reports. */
  async function selected(files: Record<string, string>, targets: object): Promise<string[]> {
    const cwd = await project({
      ...files,
      ".xlinter.yaml": JSON.stringify({
        version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
        rules: { names: { type: "file-name", pattern: "^no-such-name$", targets } },
      }),
    });
    return (await lintProject({ cwd })).findings.map((f) => f.locator.file);
  }

  it("includes every target when the include list is empty", async () => {
    expect(await selected({ "a.md": "", "docs/b.md": "" }, { include: [] }))
      .toEqual(["a.md", "docs/b.md"]);
  });

  it("skips nested Git checkouts in a walk", async () => {
    const files = {
      "a.md": "",
      "clone/.git/HEAD": "", "clone/b.md": "",
      "libs/submodule/.git": "gitdir: ../../modules/submodule\n", "libs/submodule/c.md": "",
      "libs/d.md": "",
    };
    expect(await selected(files, {})).toEqual(["a.md", "libs/d.md"]);
  });
});

it("loads a rule pack from a default array export", async () => {
  const cwd = await project({
    ".xlinter.yaml": JSON.stringify({
      version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
      plugins: ["./pack.mjs"], rules: { probe: { type: "./pack.mjs:probe" } },
    }),
    "pack.mjs": `
      export default [{
        type: "probe",
        meta: {
          summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r",
          onUnobservable: "error",
          optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        },
        async check(ctx) {
          ctx.report({ kind: "other", message: "from the pack", locator: { file: "pack.mjs" } });
        },
      }];`,
  });
  expect((await lintProject({ cwd })).findings).toMatchObject([
    { ruleId: "local/probe", message: "from the pack" },
  ]);
});
