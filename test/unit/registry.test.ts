import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { XlinterConfigError } from "../../src/config/types.js";
import {
  builtinRegistry,
  loadPlugins,
  qualifiedTypesNamed,
  resolveType,
} from "../../src/rule/registry.js";

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function writePlugins(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-registry-"));
  tempDirs.push(dir);
  await Promise.all(Object.entries(files).map(([n, b]) => writeFile(path.join(dir, n), b)));
  return dir;
}

const packSource = (type: string, aliases?: string[]): string =>
  `export const rules = [{ type: ${JSON.stringify(type)}, meta: { summary: "Test", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "Fix.", onUnobservable: "error", ${aliases ? `aliases: ${JSON.stringify(aliases)},` : ""} optionsSchema: { safeParse: (v) => ({ success: true, data: v }) } }, check() {} }];\n`;

describe("registry plugin loading and uniqueness", () => {
  it("resolves qualified plugin types directly without alias deprecation", async () => {
    const dir = await writePlugins({ "pack.mjs": packSource("my-rule", ["legacy-rule"]) });
    const registry = builtinRegistry();
    await loadPlugins(registry, [{ specifier: "./pack.mjs", definedIn: path.join(dir, ".xlinter.yaml") }]);

    expect(resolveType(registry, "./pack.mjs:my-rule")).toMatchObject({ canonical: "./pack.mjs:my-rule", viaAlias: false });
    expect(resolveType(registry, "legacy-rule")).toMatchObject({ canonical: "./pack.mjs:my-rule", viaAlias: true });
    expect(resolveType(registry, "my-rule")).toBeUndefined();
  });

  it("finds the qualified types behind an unqualified plugin rule name", async () => {
    const dir = await writePlugins({ "a.mjs": packSource("my-rule"), "b.mjs": packSource("my-rule") });
    const registry = builtinRegistry();
    const definedIn = path.join(dir, ".xlinter.yaml");
    await loadPlugins(registry, [
      { specifier: "./a.mjs", definedIn },
      { specifier: "./b.mjs", definedIn },
    ]);

    expect(qualifiedTypesNamed(registry, "my-rule")).toEqual(["./a.mjs:my-rule", "./b.mjs:my-rule"]);
    expect(qualifiedTypesNamed(registry, "rule")).toEqual([]);
    expect(qualifiedTypesNamed(registry, "./a.mjs:my-rule")).toEqual([]);
    expect(qualifiedTypesNamed(registry, "file-name")).toEqual([]);
  });

  it("rejects non-kebab-case plugin rule types", async () => {
    const dir = await writePlugins({ "bad.mjs": packSource("MyRule") });
    const configFile = path.join(dir, ".xlinter.yaml");
    await expect(loadPlugins(builtinRegistry(), [{ specifier: "./bad.mjs", definedIn: configFile }])).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [{ message: 'rule type "MyRule" in plugin "./bad.mjs" must be kebab-case', file: configFile }],
    });
  });

  it("rejects duplicate aliases across plugins and names both claimants", async () => {
    const dir = await writePlugins({
      "a.mjs": packSource("my-rule", ["shared"]),
      "b.mjs": packSource("my-rule", ["shared"]),
    });
    const cfgA = path.join(dir, "a.yaml");
    const cfgB = path.join(dir, "b.yaml");
    await expect(
      loadPlugins(builtinRegistry(), [
        { specifier: "./a.mjs", definedIn: cfgA },
        { specifier: "./b.mjs", definedIn: cfgB },
      ]),
    ).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [{
        message: `duplicate rule alias "shared" for "./b.mjs:my-rule" (already claimed by "./a.mjs:my-rule" in ${cfgA})`,
        file: cfgB,
      }],
    });
  });

  it("rejects aliases colliding with built-in types, plugin types, or repeated in one rule", async () => {
    const dir = await writePlugins({
      "builtin.mjs": packSource("my-rule", ["file-name"]),
      "base.mjs": packSource("first"),
      "shadow.mjs": packSource("second", ["./base.mjs:first"]),
      "dup.mjs": packSource("dup-rule", ["same", "same"]),
    });
    const cfg = path.join(dir, ".xlinter.yaml");

    await expect(loadPlugins(builtinRegistry(), [{ specifier: "./builtin.mjs", definedIn: cfg }])).rejects.toThrow(XlinterConfigError);
    await expect(loadPlugins(builtinRegistry(), [{ specifier: "./base.mjs", definedIn: cfg }, { specifier: "./shadow.mjs", definedIn: cfg }])).rejects.toThrow(/conflicts with rule type "\.\/base\.mjs:first"/);
    await expect(loadPlugins(builtinRegistry(), [{ specifier: "./dup.mjs", definedIn: cfg }])).rejects.toThrow(/duplicate rule alias "same"/);
  });

  it.each(["markdownlint", "MarkdownLint"])("rejects the adapter name %s as an alias", async (alias) => {
    const dir = await writePlugins({ "pack.mjs": packSource("my-rule", [alias]) });
    const configFile = path.join(dir, ".xlinter.yaml");
    await expect(loadPlugins(builtinRegistry(), [{ specifier: "./pack.mjs", definedIn: configFile }])).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [{
        message: `rule alias "${alias}" for "./pack.mjs:my-rule" is reserved for the markdownlint adapter — choose another alias`,
        file: configFile,
      }],
    });
  });

  it("lets one module declared under two specifiers keep its aliases", async () => {
    const dir = await writePlugins({ "pack.mjs": packSource("my-rule", ["old-name"]) });
    const registry = builtinRegistry();
    await loadPlugins(registry, [
      { specifier: "../pack.mjs", definedIn: path.join(dir, "presets", "base.yaml") },
      { specifier: "./pack.mjs", definedIn: path.join(dir, ".xlinter.yaml") },
    ]);

    expect(resolveType(registry, "../pack.mjs:my-rule")).toMatchObject({ viaAlias: false });
    expect(resolveType(registry, "./pack.mjs:my-rule")).toMatchObject({ viaAlias: false });
    expect(resolveType(registry, "old-name")).toMatchObject({
      canonical: "../pack.mjs:my-rule",
      viaAlias: true,
    });
  });

  it("rejects a rule type registered after an alias that claims its name", async () => {
    const dir = await writePlugins({
      "a.mjs": packSource("first", ["./b.mjs:my-rule"]),
      "b.mjs": packSource("my-rule"),
    });
    const cfgA = path.join(dir, "a.yaml");
    const cfgB = path.join(dir, "b.yaml");
    await expect(
      loadPlugins(builtinRegistry(), [
        { specifier: "./a.mjs", definedIn: cfgA },
        { specifier: "./b.mjs", definedIn: cfgB },
      ]),
    ).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [{
        message: `rule type "./b.mjs:my-rule" conflicts with alias "./b.mjs:my-rule" of "./a.mjs:first" (first registered by ${cfgA})`,
        file: cfgB,
      }],
    });
  });
});
