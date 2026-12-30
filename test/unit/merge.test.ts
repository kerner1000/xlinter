import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadMarkdownlintRules } from "../../src/adapters/markdownlint/rule-catalog.js";
import { mergeConfigs as merge } from "../../src/config/merge.js";
import { validateRawConfig } from "../../src/config/schema.js";
import { XlinterConfigError, type RawConfig } from "../../src/config/types.js";

const lookup = await loadMarkdownlintRules();
const mergeConfigs = (layers: readonly RawConfig[], rootBase = "/cfg") =>
  merge(layers, rootBase, lookup);

function layer(partial: Partial<RawConfig> & { file: string }): RawConfig {
  return {
    version: 1,
    namespace: "local",
    extends: [],
    ignore: [],
    rules: {},
    exemptions: [],
    adapters: {},
    plugins: [],
    ...partial,
  };
}

describe("mergeConfigs — rule instance keying", () => {
  it("qualifies a bare rule name with the defining layer's namespace", () => {
    const resolved = mergeConfigs([
      layer({
        file: "/cfg/base.yaml",
        namespace: "acme",
        rules: { docs: { type: "file-name", params: {} } },
      }),
    ]);
    expect([...resolved.rules.keys()]).toEqual(["acme/docs"]);
    expect(resolved.rules.get("acme/docs")?.type).toBe("file-name");
  });

  it("keeps a name containing '/' as the full instance id", () => {
    const resolved = mergeConfigs([
      layer({
        file: "/cfg/base.yaml",
        namespace: "acme",
        rules: { "other/thing": { type: "file-name", params: {} } },
      }),
    ]);
    expect(resolved.rules.has("other/thing")).toBe(true);
    expect(resolved.rules.has("acme/other/thing")).toBe(false);
  });

  it("lets a child layer override an inherited instance by full id", () => {
    const parent = layer({
      file: "/cfg/parent.yaml",
      namespace: "base",
      rules: { docs: { type: "file-name", severity: "warn", params: {} } },
    });
    const child = layer({
      file: "/cfg/child.yaml",
      namespace: "child",
      rules: { "base/docs": { severity: "error", params: {} } },
    });
    const resolved = mergeConfigs([parent, child]);
    expect(resolved.rules.size).toBe(1);
    const entry = resolved.rules.get("base/docs");
    expect(entry?.type).toBe("file-name");
    expect(entry?.severity).toBe("error");
    expect(entry?.definedIn).toBe("/cfg/child.yaml");
  });
});

describe("mergeConfigs — per-entry field semantics", () => {
  const parent = () =>
    layer({
      file: "/cfg/parent.yaml",
      namespace: "base",
      rules: {
        docs: {
          type: "file-name",
          severity: "warn",
          targets: { include: ["docs/**"] },
          onEmpty: "error",
          params: { pattern: "^[a-z-]+\\.md$", allowIndex: true },
        },
      },
    });

  it("replaces severity per-field, keeping unmentioned fields", () => {
    const child = layer({
      file: "/cfg/child.yaml",
      namespace: "child",
      rules: { "base/docs": { severity: "error", params: {} } },
    });
    const entry = mergeConfigs([parent(), child]).rules.get("base/docs");
    expect(entry?.severity).toBe("error");
    expect(entry?.include).toEqual(["docs/**"]);
    expect(entry?.onEmpty).toBe("error");
    // Child supplied no params, so the parent's params survive untouched.
    expect(entry?.params).toEqual({ pattern: "^[a-z-]+\\.md$", allowIndex: true });
  });

  it("replaces params WHOLE when the child supplies any param key (no deep merge)", () => {
    const child = layer({
      file: "/cfg/child.yaml",
      namespace: "child",
      rules: { "base/docs": { params: { pattern: "^other$" } } },
    });
    const entry = mergeConfigs([parent(), child]).rules.get("base/docs");
    expect(entry?.params).toEqual({ pattern: "^other$" });
    expect(entry?.params).not.toHaveProperty("allowIndex");
  });

  it("treats type as immutable across layers", () => {
    const child = layer({
      file: "/cfg/child.yaml",
      namespace: "child",
      rules: { "base/docs": { type: "nodes", params: {} } },
    });
    expect(() => mergeConfigs([parent(), child])).toThrow(XlinterConfigError);
    expect(() => mergeConfigs([parent(), child])).toThrow(/type is immutable across config layers/);
  });
});

describe("mergeConfigs — 'off' tombstones", () => {
  const defining = () =>
    layer({
      file: "/cfg/parent.yaml",
      namespace: "base",
      rules: { docs: { type: "file-name", params: {} } },
    });

  it("removes an instance disabled by a later layer", () => {
    const off = layer({
      file: "/cfg/child.yaml",
      namespace: "child",
      rules: { "base/docs": "off" },
    });
    const resolved = mergeConfigs([defining(), off]);
    expect(resolved.rules.has("base/docs")).toBe(false);
    expect(resolved.rules.size).toBe(0);
    expect(resolved.notes).toEqual([]);
  });

  it("notes each undefined instance once and names the first layer that turns it off", () => {
    const first = layer({
      file: "/cfg/first.yaml",
      namespace: "base",
      rules: { typo: "off", "optional/docs": "off" },
    });
    const second = layer({
      file: "/cfg/second.yaml",
      rules: { "base/typo": "off" },
    });
    const resolved = mergeConfigs([first, second]);
    expect(resolved.rules.size).toBe(0);
    expect(resolved.notes).toEqual([
      { ruleId: "base/typo", message: expect.stringContaining("/cfg/first.yaml") },
      { ruleId: "optional/docs", message: expect.stringContaining("/cfg/first.yaml") },
    ]);
  });

  it("does not note a disable whose instance is defined in a later layer", () => {
    const off = layer({ file: "/cfg/first.yaml", rules: { "base/docs": "off" } });
    const resolved = mergeConfigs([off, defining()]);
    expect(resolved.rules.get("base/docs")?.type).toBe("file-name");
    expect(resolved.notes).toEqual([]);
  });

  it("re-enables when a later layer restates the entry after 'off'", () => {
    const off = layer({
      file: "/cfg/mid.yaml",
      namespace: "mid",
      rules: { "base/docs": "off" },
    });
    const restate = layer({
      file: "/cfg/leaf.yaml",
      namespace: "leaf",
      rules: { "base/docs": { params: {} } },
    });
    const resolved = mergeConfigs([defining(), off, restate]);
    const entry = resolved.rules.get("base/docs");
    expect(entry?.enabled).toBe(true);
    expect(entry?.type).toBe("file-name");
    expect(entry?.definedIn).toBe("/cfg/leaf.yaml");
  });
});

describe("mergeConfigs — list and adapter merging", () => {
  it("concatenates and dedupes ignore patterns", () => {
    const a = layer({ file: "/cfg/a.yaml", ignore: ["a/**", "b/**"] });
    const b = layer({ file: "/cfg/b.yaml", ignore: ["b/**", "c/**"] });
    expect(mergeConfigs([a, b]).ignore).toEqual(["a/**", "b/**", "c/**"]);
  });

  it("keeps the first root declaration by path resolved from the entry config", () => {
    const entryDir = path.resolve("consumer");
    const presetRoot = { path: "a", kind: "preset" };
    const otherPresetRoot = { path: "b", kind: "preset" };
    const entryRoot = { path: "c", kind: "entry" };
    const resolved = mergeConfigs([
      layer({ file: path.resolve("preset", "base.yaml"), roots: [presetRoot, otherPresetRoot] }),
      layer({
        file: path.resolve("shared", ".xlinter.yaml"),
        roots: [
          { path: "./a/", kind: "entry" },
          { path: path.join(entryDir, "a"), kind: "entry" },
          entryRoot,
          { path: "unused/../b", kind: "entry" },
        ],
      }),
    ], entryDir);
    expect(resolved.roots).toEqual([presetRoot, otherPresetRoot, entryRoot]);
  });

  it("concatenates exemptions in layer order without deduping", () => {
    const a = layer({
      file: "/cfg/a.yaml",
      exemptions: [{ rule: "base/docs", file: "README.md", reason: "legacy" }],
    });
    const b = layer({
      file: "/cfg/b.yaml",
      exemptions: [{ rule: "base/docs", file: "README.md", reason: "legacy" }],
    });
    const resolved = mergeConfigs([a, b]);
    expect(resolved.exemptions).toHaveLength(2);
    expect(resolved.exemptions[0]?.reason).toBe("legacy");
  });

  it("merges the markdownlint adapter rules record across layers", () => {
    // Built through the schema, so defaults it would fill per layer show up here.
    const a = validateRawConfig(
      {
        version: 1,
        adapters: {
          markdownlint: {
            severity: "warn",
            rules: { MD013: "warn", MD001: "error" },
            onUnavailable: "skipped",
          },
        },
      },
      "/cfg/a.yaml",
    );
    const b = validateRawConfig(
      { version: 1, adapters: { markdownlint: { rules: { MD013: "off" } } } },
      "/cfg/b.yaml",
    );
    const md = mergeConfigs([a, b]).adapters.markdownlint;
    expect(md?.rules).toEqual({ MD001: "error", MD013: "off" });
    // Fields the child did not supply fall back to the parent's values.
    expect(md?.severity).toBe("warn");
    expect(md?.onUnavailable).toBe("skipped");
  });

  it("merges markdownlint IDs and aliases case-insensitively and preserves unrelated keys", () => {
    const parent = validateRawConfig(
      {
        version: 1,
        adapters: {
          markdownlint: {
            rules: { md013: "off", MD001: "warn", "Line-Length": "note" },
          },
        },
      },
      "/cfg/parent.yaml",
    );
    const child = validateRawConfig(
      {
        version: 1,
        adapters: {
          markdownlint: {
            rules: { MD013: "error", "line-length": "warn" },
          },
        },
      },
      "/cfg/child.yaml",
    );
    const md = mergeConfigs([parent, child]).adapters.markdownlint;
    expect(md?.rules).toEqual({ MD013: "error", MD001: "warn" });
    expect(Object.keys(md?.rules ?? {})).toEqual(["MD013", "MD001"]);
  });

  it("keeps the winning markdownlint spelling across aliases, IDs and unknown keys", () => {
    const parent = layer({
      file: "/cfg/parent.yaml",
      adapters: { markdownlint: { rules: {
        "first-line-heading": "error", MD013: "warn", future: "note", headings: "warn",
      } } },
    });
    const child = layer({
      file: "/cfg/child.yaml",
      adapters: { markdownlint: { rules: {
        "FIRST-line-H1": "off", md041: "warn", FUTURE: "error", Future: "off",
      } } },
    });
    expect(mergeConfigs([parent, child]).adapters.markdownlint?.rules).toEqual({
      "FIRST-line-H1": "off", MD013: "warn", FUTURE: "error", headings: "warn",
    });
  });

  it("keeps the first key within a layer while letting a later layer override case-insensitively", () => {
    const single = layer({
      file: "/cfg/single.yaml",
      adapters: { markdownlint: { rules: { md013: "warn", MD013: "error" } } },
    });
    expect(mergeConfigs([single]).adapters.markdownlint?.rules).toEqual({ md013: "warn" });

    const parent = layer({
      file: "/cfg/parent.yaml",
      adapters: { markdownlint: { rules: { Md013: "note" } } },
    });
    const child = layer({
      file: "/cfg/child.yaml",
      adapters: { markdownlint: { rules: { MD013: "error", md013: "off" } } },
    });
    const md = mergeConfigs([single, parent, child]).adapters.markdownlint;
    expect(md?.rules).toEqual({ MD013: "error" });
    expect(Object.keys(md?.rules ?? {})).toEqual(["MD013"]);
  });

  it("merges prototype-named markdownlint rule keys safely", () => {
    const parentRules: Record<string, "error" | "warn" | "note" | "off"> = Object.fromEntries([
      ["constructor", "off"],
      ["toString", "warn"],
      ["__proto__", "off"],
    ]);
    const parent = layer({
      file: "/cfg/parent.yaml",
      adapters: { markdownlint: { rules: parentRules } },
    });
    const child = layer({
      file: "/cfg/child.yaml",
      adapters: { markdownlint: { rules: { CONSTRUCTOR: "error", __PROTO__: "warn" } } },
    });
    const md = mergeConfigs([parent, child]).adapters.markdownlint;
    expect(md?.rules).toEqual(
      Object.fromEntries([
        ["CONSTRUCTOR", "error"],
        ["toString", "warn"],
        ["__PROTO__", "warn"],
      ]),
    );
    expect(Object.getPrototypeOf(md?.rules)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).CONSTRUCTOR).toBeUndefined();

    // Reverse: an own "__proto__" key in the child overrides parent's "__PROTO__" without
    // altering the returned object's prototype or Object.prototype.
    const reverseChild = layer({
      file: "/cfg/reverse-child.yaml",
      adapters: { markdownlint: { rules: parentRules } },
    });
    const reverseMd = mergeConfigs([child, reverseChild]).adapters.markdownlint;
    expect(Object.getPrototypeOf(reverseMd?.rules)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(reverseMd?.rules, "__proto__")?.value).toBe("off");
    expect(Object.keys(reverseMd?.rules ?? {})).toEqual(["constructor", "__proto__", "toString"]);
  });
});

describe("mergeConfigs — keys a layer inherits", () => {
  const parse = (data: Record<string, unknown>, file: string): RawConfig =>
    validateRawConfig({ version: 1, ...data }, file);

  it("applies defaults once, after merging, when no layer sets a key", () => {
    const resolved = mergeConfigs([
      parse({ adapters: { markdownlint: {} } }, "/cfg/parent.yaml"),
      parse({}, "/cfg/child.yaml"),
    ]);
    expect(resolved.discovery).toBe("auto");
    expect(resolved.roots).toEqual([{ path: ".", kind: "repo" }]);
    expect(resolved.adapters.markdownlint).toEqual({
      severity: "error",
      rules: {},
      onUnavailable: "error",
    });
  });

  it("keeps the parent's discovery when the child omits it, and the child's when it sets one", () => {
    const parent = parse({ discovery: "tracked" }, "/cfg/parent.yaml");
    expect(mergeConfigs([parent, parse({}, "/cfg/child.yaml")]).discovery).toBe("tracked");
    expect(
      mergeConfigs([parent, parse({ discovery: "walk" }, "/cfg/child.yaml")]).discovery,
    ).toBe("walk");
  });

  it("takes the adapter's config, severity and onUnavailable from a child that sets them", () => {
    const adapter = (markdownlint: Record<string, unknown>) => ({ adapters: { markdownlint } });
    const resolved = mergeConfigs([
      parse(
        adapter({ config: "parent.json", severity: "warn", onUnavailable: "skipped" }),
        "/cfg/parent.yaml",
      ),
      // The child restates the defaults, so a merge that took them for omitted keys would fail.
      parse(
        adapter({ config: "child.json", severity: "error", onUnavailable: "error" }),
        "/cfg/child.yaml",
      ),
    ]);
    expect(resolved.adapters.markdownlint).toEqual({
      config: { value: "child.json", definedIn: "/cfg/child.yaml" },
      severity: "error",
      rules: {},
      onUnavailable: "error",
    });
  });

  it("adds no root for a layer that omits roots", () => {
    const resolved = mergeConfigs([
      parse({}, "/cfg/parent.yaml"),
      parse({ roots: [{ path: "docs" }] }, "/cfg/child.yaml"),
    ]);
    expect(resolved.roots).toEqual([{ path: "docs", kind: "repo" }]);
  });

  it("falls back to the default root when every layer adds none", () => {
    const resolved = mergeConfigs([
      parse({ roots: [] }, "/cfg/parent.yaml"),
      parse({}, "/cfg/child.yaml"),
    ]);
    expect(resolved.roots).toEqual([{ path: ".", kind: "repo" }]);
  });
});
