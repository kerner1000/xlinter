import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, satisfies } from "../../src/config/extends.js";
import { XlinterConfigError } from "../../src/config/types.js";

const ENGINE_VERSION = "0.1.0";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-extends-test-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("loadConfig — extends resolution over real files", () => {
  it("merges a parent/child chain with the child overriding severity", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "parent.yaml"),
      [
        "version: 1",
        "namespace: base",
        "rules:",
        "  docs:",
        "    type: file-name",
        "    severity: warn",
      ].join("\n"),
    );
    await writeFile(
      path.join(dir, "child.yaml"),
      [
        "version: 1",
        "namespace: child",
        'extends: ["./parent.yaml"]',
        "rules:",
        "  base/docs:",
        "    severity: error",
      ].join("\n"),
    );

    const resolved = await loadConfig(path.join(dir, "child.yaml"), ENGINE_VERSION);
    expect(resolved.namespace).toBe("child");
    const entry = resolved.rules.get("base/docs");
    expect(entry).toBeDefined();
    expect(entry?.type).toBe("file-name");
    expect(entry?.severity).toBe("error");
  });

  it("merges a diamond (two parents extending one base) exactly once", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "base.yaml"),
      [
        "version: 1",
        "namespace: base",
        "rules:",
        "  docs:",
        "    type: file-name",
        "exemptions:",
        "  - rule: base/docs",
        "    file: README.md",
        "    reason: seed",
      ].join("\n"),
    );
    await writeFile(
      path.join(dir, "left.yaml"),
      ["version: 1", "namespace: left", 'extends: ["./base.yaml"]'].join("\n"),
    );
    await writeFile(
      path.join(dir, "right.yaml"),
      ["version: 1", "namespace: right", 'extends: ["./base.yaml"]'].join("\n"),
    );
    await writeFile(
      path.join(dir, "entry.yaml"),
      [
        "version: 1",
        "namespace: entry",
        'extends: ["./left.yaml", "./right.yaml"]',
      ].join("\n"),
    );

    const resolved = await loadConfig(path.join(dir, "entry.yaml"), ENGINE_VERSION);
    // Exemptions concatenate without dedupe — a double-merged base would show twice.
    expect(resolved.exemptions).toHaveLength(1);
    expect(resolved.rules.has("base/docs")).toBe(true);
  });

  it("throws an XlinterConfigError mentioning 'cycle' on a circular extends chain", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "a.yaml"),
      ["version: 1", "namespace: a", 'extends: ["./b.yaml"]'].join("\n"),
    );
    await writeFile(
      path.join(dir, "b.yaml"),
      ["version: 1", "namespace: b", 'extends: ["./a.yaml"]'].join("\n"),
    );

    const promise = loadConfig(path.join(dir, "a.yaml"), ENGINE_VERSION);
    await expect(promise).rejects.toThrow(XlinterConfigError);
    await expect(promise).rejects.toThrow(/cycle/);
  });

  it("rejects a config whose engine range excludes this engine", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "config.yaml"),
      ["version: 1", 'engine: ">=99"'].join("\n"),
    );

    const promise = loadConfig(path.join(dir, "config.yaml"), ENGINE_VERSION);
    await expect(promise).rejects.toThrow(XlinterConfigError);
    await expect(promise).rejects.toThrow(/requires engine ">=99"/);
  });

  it("accepts a config whose engine range matches this engine", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "config.yaml"),
      ["version: 1", 'engine: "^0.1.0"'].join("\n"),
    );

    const resolved = await loadConfig(path.join(dir, "config.yaml"), ENGINE_VERSION);
    expect(resolved.engine).toBe("^0.1.0");
  });

  it.each([
    "https://example.com/preset.yaml",
    "HTTPS://example.com/preset.yaml",
  ])("rejects URL extends %s as unsupported", async (url) => {
    const dir = await realpath(await tempDir());
    const file = path.join(dir, "child.yaml");
    await writeFile(file, ["version: 1", `extends: [${JSON.stringify(url)}]`].join("\n"));

    const error = await loadConfig(file, ENGINE_VERSION).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    expect((error as XlinterConfigError).details).toEqual([
      {
        file,
        message: `URL extends is not supported in this xlinter version: "${url}"`,
      },
    ]);
  });

  it("loads an extends entry specified as an absolute path", async () => {
    const dir = await realpath(await tempDir());
    const parentFile = path.join(dir, "parent.yaml");
    const childFile = path.join(dir, "child.yaml");
    await writeFile(
      parentFile,
      [
        "version: 1",
        "namespace: absbase",
        "rules:",
        "  docs:",
        "    type: file-name",
        "    severity: warn",
      ].join("\n"),
    );
    await writeFile(
      childFile,
      ["version: 1", "namespace: child", `extends: [${JSON.stringify(parentFile)}]`].join("\n"),
    );

    const resolved = await loadConfig(childFile, ENGINE_VERSION);
    expect(resolved.rules.get("absbase/docs")).toMatchObject({
      type: "file-name",
      severity: "warn",
    });
  });

  it.each([
    { range: ">= 0.1.0", token: ">=" },
    { range: "~0.4.0", token: "~0.4.0" },
    { range: "0.4.x", token: "0.4.x" },
    { range: "*", token: "*" },
    { range: ">=0.1.0 || >=1", token: "||" },
    { range: "", token: undefined },
    { range: "   ", token: undefined },
  ])(
    "reports unsupported engine range $range as a syntax config error, not a version mismatch",
    async ({ range, token }) => {
      const dir = await realpath(await tempDir());
      const file = path.join(dir, "config.yaml");
      await writeFile(file, ["version: 1", `engine: ${JSON.stringify(range)}`].join("\n"));

      const error = await loadConfig(file, "0.4.0").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(XlinterConfigError);
      const configError = error as XlinterConfigError;
      expect(configError.details).toHaveLength(1);
      expect(configError.details[0]).toMatchObject({ file, path: "engine" });
      const msg = configError.details[0]?.message ?? "";
      expect(msg).toContain(`invalid engine range ${JSON.stringify(range)}`);
      expect(msg).toContain("supported syntax:");
      expect(msg).not.toContain("but this xlinter is");
      if (token !== undefined) {
        expect(msg).toContain(`"${token}"`);
      } else {
        expect(msg).toContain("must not be empty");
      }
    },
  );

  it("attributes an unsupported engine range to the extended config that declared it", async () => {
    const dir = await realpath(await tempDir());
    const baseFile = path.join(dir, "base.yaml");
    const childFile = path.join(dir, "child.yaml");
    await writeFile(baseFile, ["version: 1", 'engine: "~0.4.0"'].join("\n"));
    await writeFile(
      childFile,
      ["version: 1", 'extends: ["./base.yaml"]', 'engine: ">=0.1.0"'].join("\n"),
    );

    const error = await loadConfig(childFile, "0.4.0").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    expect((error as XlinterConfigError).details).toMatchObject([
      {
        file: baseFile,
        path: "engine",
        message: expect.stringContaining('invalid engine range "~0.4.0"'),
      },
    ]);
  });
});

describe("loadConfig - an unmet engine range in a layer that fails the schema", () => {
  const unmet = `config requires engine ">=99.0.0" but this xlinter is ${ENGINE_VERSION}`;
  const unknownKey = 'Unrecognized key: "futureKey"';

  async function loadError(file: string): Promise<XlinterConfigError> {
    const error = await loadConfig(file, ENGINE_VERSION).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    return error as XlinterConfigError;
  }

  it.each([
    { name: "an unknown key", line: "futureKey: true", schemaError: { message: unknownKey } },
    {
      name: "an unknown enum value",
      line: "discovery: watch",
      schemaError: {
        message: 'Invalid option: expected one of "auto"|"tracked"|"walk"',
        path: "discovery",
      },
    },
  ])("reports the range before $name", async ({ line, schemaError }) => {
    const file = path.join(await realpath(await tempDir()), "config.yaml");
    await writeFile(file, ["version: 1", 'engine: ">=99.0.0"', line].join("\n"));

    expect((await loadError(file)).details).toEqual([
      { message: unmet, file },
      { ...schemaError, file },
    ]);
  });

  it("names the preset that declared the range, whatever the entry config's own range", async () => {
    const dir = await realpath(await tempDir());
    const preset = path.join(dir, "preset.yaml");
    const entry = path.join(dir, "entry.yaml");
    await writeFile(preset, ["version: 1", 'engine: ">=99.0.0"', "futureKey: true"].join("\n"));
    await writeFile(
      entry,
      ["version: 1", 'engine: ">=0.1.0"', 'extends: ["./preset.yaml"]'].join("\n"),
    );

    expect((await loadError(entry)).details).toEqual([
      { message: unmet, file: preset },
      { message: unknownKey, file: preset },
    ]);
  });

  it.each([
    { name: "absent", content: "version: 1\nfutureKey: true", messages: [unknownKey] },
    {
      name: "satisfied",
      content: 'version: 1\nengine: ">=0.1.0"\nfutureKey: true',
      messages: [unknownKey],
    },
    {
      name: "malformed",
      content: 'version: 1\nengine: "~99.0.0"\nfutureKey: true',
      messages: [expect.stringContaining('invalid engine range "~99.0.0"'), unknownKey],
    },
    {
      name: "not a string",
      content: "version: 1\nengine: 99\nfutureKey: true",
      messages: ["Invalid input: expected string, received number", unknownKey],
    },
    {
      name: "inside a list",
      content: '- engine: ">=99.0.0"',
      messages: ["Invalid input: expected object, received array"],
    },
    {
      name: "missing from an empty file",
      content: "",
      messages: ["Invalid input: expected object, received null"],
    },
  ])("reports only the schema errors when the range is $name", async ({ content, messages }) => {
    const file = path.join(await realpath(await tempDir()), "config.yaml");
    await writeFile(file, content);

    expect((await loadError(file)).details.map((d) => d.message)).toEqual(messages);
  });

  it("still lets the entry config override the range of a preset that passes the schema", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "preset.yaml"), ["version: 1", 'engine: ">=99.0.0"'].join("\n"));
    await writeFile(
      path.join(dir, "entry.yaml"),
      ["version: 1", 'engine: ">=0.1.0"', 'extends: ["./preset.yaml"]'].join("\n"),
    );

    const resolved = await loadConfig(path.join(dir, "entry.yaml"), ENGINE_VERSION);
    expect(resolved.engine).toBe(">=0.1.0");
  });
});

describe("loadConfig — a child keeps what its parent set and it omits", () => {
  it("keeps discovery and the markdownlint adapter's severity and onUnavailable", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "base.yaml"),
      [
        "version: 1",
        "discovery: tracked",
        "adapters:",
        "  markdownlint:",
        "    severity: warn",
        "    onUnavailable: skipped",
      ].join("\n"),
    );
    await writeFile(
      path.join(dir, ".xlinter.yaml"),
      [
        "version: 1",
        "extends: [./base.yaml]",
        "ignore: [.xlinter.yaml, base.yaml]",
        "adapters:",
        "  markdownlint:",
        '    rules: { MD047: "off" }',
      ].join("\n"),
    );

    const resolved = await loadConfig(path.join(dir, ".xlinter.yaml"), ENGINE_VERSION);
    expect(resolved.discovery).toBe("tracked");
    expect(resolved.adapters.markdownlint).toEqual({
      severity: "warn",
      rules: { MD047: "off" },
      onUnavailable: "skipped",
    });
  });

  it("keeps the parent's roots without adding the default root", async () => {
    const dir = await tempDir();
    await writeFile(
      path.join(dir, "base.yaml"),
      ["version: 1", "discovery: walk", "roots:", "  - path: sub"].join("\n"),
    );
    await writeFile(
      path.join(dir, ".xlinter.yaml"),
      ["version: 1", "extends: [./base.yaml]", "ignore: [.xlinter.yaml, base.yaml]"].join("\n"),
    );

    const resolved = await loadConfig(path.join(dir, ".xlinter.yaml"), ENGINE_VERSION);
    expect(resolved.roots).toEqual([{ path: "sub", kind: "repo" }]);
  });
});

describe("satisfies", () => {
  it("matches exact versions, with and without the '=' operator", () => {
    expect(satisfies("1.2.3", "1.2.3")).toBe(true);
    expect(satisfies("1.2.3", "=1.2.3")).toBe(true);
    expect(satisfies("1.2.4", "1.2.3")).toBe(false);
  });

  it("handles >= bounds", () => {
    expect(satisfies("0.2.0", ">=0.1.0")).toBe(true);
    expect(satisfies("0.1.0", ">=0.1.0")).toBe(true);
    expect(satisfies("0.0.9", ">=0.1.0")).toBe(false);
  });

  it("handles < bounds", () => {
    expect(satisfies("0.1.9", "<0.2.0")).toBe(true);
    expect(satisfies("0.2.0", "<0.2.0")).toBe(false);
  });

  it("handles > bounds", () => {
    expect(satisfies("0.5.1", ">0.5.0")).toBe(true);
    expect(satisfies("0.5.0", ">0.5.0")).toBe(false);
    expect(satisfies("0.4.9", ">0.5.0")).toBe(false);
  });

  it("handles <= bounds", () => {
    expect(satisfies("0.4.9", "<=0.5.0")).toBe(true);
    expect(satisfies("0.5.0", "<=0.5.0")).toBe(true);
    expect(satisfies("0.5.1", "<=0.5.0")).toBe(false);
  });

  it("parses prerelease suffixes in versions and range bounds", () => {
    expect(satisfies("0.5.0-rc.1", ">=0.5.0")).toBe(true);
    expect(satisfies("0.5.0-alpha-1.2", "^0.5.0")).toBe(true);
    expect(satisfies("0.5.0", ">=0.5.0-rc.1")).toBe(true);
    expect(satisfies("0.4.9-rc.1", ">=0.5.0")).toBe(false);
    expect(satisfies("0.5.0-rc.1", ">0.5.0")).toBe(false);
    expect(satisfies("0.5.0-", ">=0.5.0")).toBe(false);
  });

  it("pairs ^0.x on the minor version", () => {
    expect(satisfies("0.1.0", "^0.1.0")).toBe(true);
    expect(satisfies("0.1.9", "^0.1.0")).toBe(true);
    expect(satisfies("0.2.0", "^0.1.0")).toBe(false);
    expect(satisfies("0.0.9", "^0.1.0")).toBe(false);
  });

  it("pairs ^0.0.x on the patch version and respects partial zero precision", () => {
    expect(satisfies("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfies("0.0.4", "^0.0.3")).toBe(false);
    expect(satisfies("0.0.9", "^0.0.3")).toBe(false);
    expect(satisfies("0.0.2", "^0.0.3")).toBe(false);

    expect(satisfies("0.0.0", "^0.0.0")).toBe(true);
    expect(satisfies("0.0.1", "^0.0.0")).toBe(false);

    expect(satisfies("0.0.0", "^0.0")).toBe(true);
    expect(satisfies("0.0.9", "^0.0")).toBe(true);
    expect(satisfies("0.1.0", "^0.0")).toBe(false);

    expect(satisfies("0.0.0", "^0")).toBe(true);
    expect(satisfies("0.9.9", "^0")).toBe(true);
    expect(satisfies("1.0.0", "^0")).toBe(false);
  });

  it("pairs ^1.x on the major version", () => {
    expect(satisfies("1.2.0", "^1.2.0")).toBe(true);
    expect(satisfies("1.9.9", "^1.2.0")).toBe(true);
    expect(satisfies("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfies("1.1.0", "^1.2.0")).toBe(false);
  });

  it("ANDs space-separated comparators", () => {
    expect(satisfies("0.2.5", ">=0.1.0 <0.3.0")).toBe(true);
    expect(satisfies("0.3.0", ">=0.1.0 <0.3.0")).toBe(false);
    expect(satisfies("0.0.5", ">=0.1.0 <0.3.0")).toBe(false);
  });

  it("returns false for garbage ranges and garbage versions", () => {
    expect(satisfies("1.0.0", "banana")).toBe(false);
    expect(satisfies("1.0.0", "~1.0.0")).toBe(false); // tilde is not supported
    expect(satisfies("0.4.0", ">= 0.1.0")).toBe(false);
    expect(satisfies("0.4.0", "")).toBe(false);
    expect(satisfies("0.4.0", "   ")).toBe(false);
    expect(satisfies("banana", ">=1.0.0")).toBe(false);
  });
});
