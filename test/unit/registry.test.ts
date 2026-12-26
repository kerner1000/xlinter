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

  it.each([
    [
      "null-prototype object",
      "Object.create(null)",
      'rule type "<unprintable value>" in plugin "./bad.mjs" must be kebab-case',
    ],
    [
      "throwing toString()",
      '{ toString() { throw new Error("boom"); } }',
      'rule type "<unprintable value>" in plugin "./bad.mjs" must be kebab-case',
    ],
    [
      "Symbol.toPrimitive returning a Symbol",
      '{ [Symbol.toPrimitive]() { return Symbol("x"); } }',
      'rule type "<unprintable value>" in plugin "./bad.mjs" must be kebab-case',
    ],
    ["Symbol", 'Symbol("x")', 'rule type "Symbol(x)" in plugin "./bad.mjs" must be kebab-case'],
    ["invalid string", '"MyRule"', 'rule type "MyRule" in plugin "./bad.mjs" must be kebab-case'],
    ["empty string", '""', 'rule type "" in plugin "./bad.mjs" must be kebab-case'],
    ["number", "123", 'rule type "123" in plugin "./bad.mjs" must be kebab-case'],
    [
      "null",
      "null",
      'plugin "./bad.mjs" exported something that is not a rule descriptor — use defineRule()',
    ],
  ])("formats invalid plugin rule type (%s) as a config error", async (_label, typeExpr, expectedMessage) => {
    const dir = await writePlugins({ "bad.mjs": `export const rules = [{ type: ${typeExpr}, meta: {}, check() {} }];\n` });
    const configFile = path.join(dir, ".xlinter.yaml");
    const err = await loadPlugins(builtinRegistry(), [{ specifier: "./bad.mjs", definedIn: configFile }]).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(XlinterConfigError);
    expect(err).toMatchObject({
      name: "XlinterConfigError",
      details: [{ message: expectedMessage, file: configFile }],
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

  it.each([
    "markdownlint",
    "MarkdownLint",
    "markdownlint/custom",
    "MarkdownLint/MD013",
    "markdownlint/",
  ])("rejects the adapter name or prefix %s as an alias", async (alias) => {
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

  it("allows aliases that contain the adapter name without matching its name or prefix", async () => {
    const dir = await writePlugins({
      "pack.mjs": packSource("my-rule", ["markdownlint-custom", "custom/markdownlint"]),
    });
    const registry = builtinRegistry();
    await loadPlugins(registry, [{ specifier: "./pack.mjs", definedIn: path.join(dir, ".xlinter.yaml") }]);

    expect(resolveType(registry, "markdownlint-custom")).toMatchObject({
      canonical: "./pack.mjs:my-rule",
      viaAlias: true,
    });
    expect(resolveType(registry, "custom/markdownlint")).toMatchObject({
      canonical: "./pack.mjs:my-rule",
      viaAlias: true,
    });
  });

  it("loads a valid hand-built rule descriptor without defineRule()", async () => {
    const dir = await writePlugins({
      "hand.mjs": `export const rules = [{
        type: "hand-rule",
        meta: {
          summary: "Hand-built rule",
          docsFile: "/dev/null",
          defaultSeverity: "note",
          remediation: "Adjust the file.",
          onUnobservable: "skipped",
          requires: ["network"],
          aliases: ["hand-alias"],
          optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        },
        check() {},
      }];\n`,
    });
    const registry = builtinRegistry();
    await loadPlugins(registry, [{ specifier: "./hand.mjs", definedIn: path.join(dir, ".xlinter.yaml") }]);

    expect(resolveType(registry, "./hand.mjs:hand-rule")).toMatchObject({
      canonical: "./hand.mjs:hand-rule",
      viaAlias: false,
    });
    expect(resolveType(registry, "hand-alias")).toMatchObject({
      canonical: "./hand.mjs:hand-rule",
      viaAlias: true,
    });
  });

  it.each([
    ["non-object rule", "null", "not a rule descriptor"],
    ["array rule", "[]", "not a rule descriptor"],
    ["non-object meta", '{ type: "bad", meta: "nope", check() {} }', "not a rule descriptor"],
    ["array meta", '{ type: "bad", meta: [], check() {} }', "not a rule descriptor"],
    ["non-string type", '{ type: 123, meta: {}, check() {} }', "must be kebab-case"],
    ["empty type", '{ type: "", meta: {}, check() {} }', "must be kebab-case"],
    [
      "missing optionsSchema",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error" }, check() {} }',
      "meta.optionsSchema",
    ],
    [
      "optionsSchema without safeParse",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", optionsSchema: {} }, check() {} }',
      "meta.optionsSchema",
    ],
    [
      "missing summary",
      '{ type: "bad", meta: { docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.summary",
    ],
    [
      "blank summary",
      '{ type: "bad", meta: { summary: "   ", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.summary",
    ],
    [
      "missing docsFile",
      '{ type: "bad", meta: { summary: "s", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.docsFile",
    ],
    [
      "invalid defaultSeverity",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "fatal", remediation: "r", onUnobservable: "error", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.defaultSeverity",
    ],
    [
      "missing remediation",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", onUnobservable: "error", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.remediation",
    ],
    [
      "invalid onUnobservable",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "warn", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.onUnobservable",
    ],
    [
      "string aliases",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", aliases: "old", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.aliases",
    ],
    [
      "number aliases",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", aliases: 123, optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.aliases",
    ],
    [
      "non-string alias entry",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", aliases: [123], optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.aliases",
    ],
    [
      "non-array requires",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", requires: "network", optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.requires",
    ],
    [
      "non-string requires entry",
      '{ type: "bad", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r", onUnobservable: "error", requires: [42], optionsSchema: { safeParse: () => ({ success: true, data: {} }) } }, check() {} }',
      "meta.requires",
    ],
  ])("rejects malformed plugin descriptor (%s) as a config error", async (_label, ruleExpr, expectedText) => {
    const dir = await writePlugins({ "bad.mjs": `export const rules = [${ruleExpr}];\n` });
    const configFile = path.join(dir, ".xlinter.yaml");
    await expect(loadPlugins(builtinRegistry(), [{ specifier: "./bad.mjs", definedIn: configFile }])).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [
        expect.objectContaining({
          message: expect.stringMatching(new RegExp(`\\./bad\\.mjs.*${expectedText}|${expectedText}.*\\./bad\\.mjs`)),
          file: configFile,
        }),
      ],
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
