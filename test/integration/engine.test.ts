import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as catalog from "../../src/adapters/markdownlint/rule-catalog.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import { defineRule, lintProject, XlinterConfigError, type RunResult } from "../../src/index.js";

const reposDir = fileURLToPath(new URL("./repos/", import.meta.url));
const configOf = (repo: string): string => path.join(reposDir, repo, ".xlinter.yaml");
const fixtureDirs: string[] = [];

afterAll(async () => {
  for (const dir of fixtureDirs) await rm(dir, { recursive: true, force: true });
});

/** A temp directory holding `.xlinter.yaml` and, optionally, more files, in subdirectories too. */
async function configDir(files: Record<string, string[]>): Promise<string> {
  // Real path: the config loader resolves symlinks, such as macOS's /var -> /private/var.
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-engine-")));
  fixtureDirs.push(dir);
  for (const [name, lines] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), [...lines, ""].join("\n"));
  }
  return dir;
}

/** A walk-discovery `.xlinter.yaml` that ignores itself and `pack.mjs`. */
function walkConfig(config: Record<string, unknown>): string[] {
  return [
    JSON.stringify({
      version: 1, discovery: "walk", ignore: [".xlinter.yaml", "pack.mjs"], ...config,
    }),
  ];
}

/** A `pack.mjs` exporting one rule, `probe`, with the given check body. */
function probePack(check: string): string[] {
  return [
    "export const rules = [{",
    '  type: "probe",',
    "  meta: {",
    '    summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r",',
    '    onUnobservable: "error", aliases: ["probe"],',
    "    optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },",
    "  },",
    `  async check(ctx) { ${check} },`,
    "}];",
  ];
}

describe("lintProject end-to-end", () => {
  it("basic repo: envelope shape, violation finding, rollups, failed", async () => {
    const result = await lintProject({ configFile: configOf("basic") });

    // JSON-envelope shape.
    expect(result.schemaVersion).toBe(1);
    expect(Array.isArray(result.findings)).toBe(true);
    expect(Array.isArray(result.notes)).toBe(true);
    expect(Array.isArray(result.instances)).toBe(true);
    expect(result.summary).toMatchObject({ instances: 3 });
    expect(result.failed).toBe(true);

    // The deliberate file-name violation.
    const violation = result.findings.find((f) => f.ruleId === "local/doc-names");
    expect(violation).toBeDefined();
    expect(violation).toMatchObject({
      ruleId: "local/doc-names",
      ruleType: "file-name",
      kind: "mismatch",
      severity: "error",
    });
    expect(violation?.locator.file).toBe("docs/Bad_Name.md");
    expect(violation?.remediation).toBeTruthy();

    // Instance rollups present, one per instance.
    const byId = new Map(result.instances.map((i) => [i.ruleId, i]));
    expect(byId.get("local/doc-names")).toMatchObject({
      ruleType: "file-name",
      outcome: "error",
      findingCount: 1,
    });
    expect(byId.get("local/app-config")).toMatchObject({ outcome: "pass", findingCount: 0 });
    expect(byId.get("local/broken-yaml")).toMatchObject({ outcome: "error" });
  });

  it("basic repo: malformed yaml surfaces as a parse-error finding", async () => {
    const result = await lintProject({ configFile: configOf("basic") });
    const parseError = result.findings.find((f) => f.kind === "parse-error");
    expect(parseError).toBeDefined();
    expect(parseError).toMatchObject({
      ruleId: "local/broken-yaml",
      ruleType: "nodes",
      severity: "error",
      kind: "parse-error",
    });
    expect(parseError?.locator.file).toBe("broken.yaml");
    expect(parseError?.message).toContain("cannot parse target");
  });

  it("clean repo: failed false, outcomes pass and na", async () => {
    const result = await lintProject({ configFile: configOf("clean") });
    expect(result.schemaVersion).toBe(1);
    expect(result.failed).toBe(false);
    expect(result.findings).toHaveLength(0);

    const byId = new Map(result.instances.map((i) => [i.ruleId, i]));
    expect(byId.get("local/doc-names")?.outcome).toBe("pass");
    expect(byId.get("local/never-matches")?.outcome).toBe("na");
    for (const inst of result.instances) {
      expect(["pass", "na"]).toContain(inst.outcome);
    }
  });

  it("extends chain: child layer overrides severity to warn via full-ID reference", async () => {
    const result = await lintProject({ configFile: configOf("extends-chain") });
    const finding = result.findings.find((f) => f.ruleId === "local/doc-names");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("warn");
    expect(finding?.kind).toBe("mismatch");
    // failOn defaults to "error": a warn finding must not fail the run.
    expect(result.failed).toBe(false);
  });

  it("extends chain: failOn warn makes the warn finding fail the run", async () => {
    const result = await lintProject({
      configFile: configOf("extends-chain"),
      failOn: "warn",
    });
    expect(result.findings.some((f) => f.severity === "warn")).toBe(true);
    expect(result.failed).toBe(true);
  });

  it("plugin rule: qualified type id, instance ruleId, finding surfaces", async () => {
    const result = await lintProject({ configFile: configOf("plugin-rule") });
    const finding = result.findings.find((f) => f.message === "plugin ran");
    expect(finding).toBeDefined();
    expect(finding).toMatchObject({
      ruleId: "local/always",
      ruleType: "./rules/pack.js:always-fails",
      kind: "other",
      severity: "error",
    });
    expect(result.notes).toEqual([]);
    expect(result.failed).toBe(true);

    const rollup = result.instances.find((i) => i.ruleId === "local/always");
    expect(rollup).toMatchObject({
      ruleType: "./rules/pack.js:always-fails",
      outcome: "error",
      findingCount: 1,
    });
  });

  it("exemptions: absence finding suppressed, run passes, note mentions exempted", async () => {
    const result = await lintProject({ configFile: configOf("exemptions") });
    expect(result.failed).toBe(false);
    expect(result.findings).toHaveLength(0);
    const note = result.notes.find((n) => n.message.includes("exempted"));
    expect(note).toBeDefined();
    expect(note?.ruleId).toBe("local/pairing");
    expect(result.instances.find((i) => i.ruleId === "local/pairing")?.outcome).toBe("pass");
  });

  it("reports a duplicate exemption across config layers", async () => {
    const result = await lintProject({
      cwd: path.join(reposDir, "exemptions"),
      configFile: "duplicate.yaml",
    });

    expect(result.findings).toEqual([
      expect.objectContaining({
        ruleId: "local/pairing",
        ruleType: "exemptions",
        severity: "error",
        locator: { file: "AGENTS.md" },
        message: expect.stringContaining("duplicate exemption"),
      }),
    ]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]?.message).toContain("exempted:");
    expect(result.failed).toBe(true);
  });

  it("stale exemption: audit error when the entry suppressed nothing", async () => {
    const result = await lintProject({ configFile: configOf("exemptions-stale") });
    expect(result.failed).toBe(true);
    const audit = result.findings.find((f) => f.message.includes("suppressed nothing"));
    expect(audit).toBeDefined();
    expect(audit).toMatchObject({
      ruleId: "local/pairing",
      ruleType: "exemptions",
      severity: "error",
      kind: "other",
    });
    expect(audit?.locator.file).toBe("AGENTS.md");
  });

  it("rejects paths that do not exist with one detail each, not by exiting", async () => {
    const cwd = path.join(reposDir, "clean");
    const error: unknown = await lintProject({
      cwd,
      paths: ["no-such-a", "docs", "no-such-b"],
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    expect((error as XlinterConfigError).details).toEqual([
      { message: `lint path not found: no-such-a (${path.join(cwd, "no-such-a")})` },
      { message: `lint path not found: no-such-b (${path.join(cwd, "no-such-b")})` },
    ]);
  });

  it("resolves relative paths against cwd, not the process directory", async () => {
    const result = await lintProject({ cwd: path.join(reposDir, "clean"), paths: ["docs"] });
    expect(result.failed).toBe(false);
    expect(result.instances.find((i) => i.ruleId === "local/doc-names")).toMatchObject({
      outcome: "pass",
      targetsMatched: 2,
    });
  });

  it("resolves a relative explicit config against cwd and overrides discovery", async () => {
    const result = await lintProject({
      cwd: path.join(reposDir, "basic"),
      configFile: "../clean/.xlinter.yaml",
    });
    expect(result.instances.map(({ ruleId }) => ruleId)).toEqual([
      "local/doc-names",
      "local/never-matches",
    ]);
  });

  it("reports every invalid selected instance, not only the first", async () => {
    const cwd = await configDir({
      ".xlinter.yaml": [
        "version: 1",
        "discovery: walk",
        "rules:",
        "  a:",
        "    type: no-such-type",
        "  b:",
        "    type: file-name",
        "  c:",
        "    type: file-name",
        '    pattern: "^x$"',
      ],
    });
    const error: unknown = await lintProject({ cwd }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    expect((error as XlinterConfigError).details.map((d) => d.message)).toEqual([
      'unknown rule type "no-such-type" for instance "local/a" (no plugins configured)',
      expect.stringContaining('invalid options for "local/b" (file-name)'),
    ]);

    // Under a rules filter, only the selected instances are checked.
    const result = await lintProject({ cwd, rulesFilter: ["local/c"] });
    expect(result.instances.map(({ ruleId }) => ruleId)).toEqual(["local/c"]);
  });

  it("names the config that set an inherited discovery in its error", async () => {
    const cwd = await configDir({
      "base.yaml": ["version: 1", "discovery: tracked"],
      ".xlinter.yaml": ["version: 1", "extends: [./base.yaml]"],
    });
    const error: unknown = await lintProject({ cwd }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    expect((error as XlinterConfigError).details).toEqual([
      {
        message: `discovery "tracked" requires a git repository, but ${cwd} is not one`,
        file: path.join(cwd, "base.yaml"),
      },
    ]);
  });

  it.each(["error", "skipped"])("honors markdownlint onUnavailable %s for a missing catalog", async (onUnavailable) => {
    const cwd = await configDir({
      ".xlinter.yaml": walkConfig({
        adapters: { markdownlint: { onUnavailable, rules: { "line-length": "warn" } } },
      }),
      "doc.md": ["# Title"],
    });
    const load = vi.spyOn(catalog, "loadMarkdownlintRules").mockRejectedValueOnce(new Error("missing catalog"));
    try {
      const result = await lintProject({ cwd });
      expect(result.failed).toBe(onUnavailable === "error");
      expect(result.instances).toMatchObject([{ ruleId: "markdownlint", outcome: onUnavailable }]);
      expect(result.findings).toMatchObject(onUnavailable === "skipped" ? [] : [
        { kind: "unobservable", message: expect.stringContaining("missing catalog") },
      ]);
    } finally {
      load.mockRestore();
    }
  });

  it("lets a child layer override a parent markdownlint rule regardless of letter case", async () => {
    const longLine = "word ".repeat(20).trim();
    const reenableDir = await configDir({
      "base.yaml": [
        "version: 1",
        "discovery: walk",
        "ignore: [.xlinter.yaml, base.yaml]",
        "adapters:",
        "  markdownlint:",
        "    rules:",
        '      md013: "off"',
        '      md041: "off"',
      ],
      ".xlinter.yaml": [
        "version: 1",
        "extends: [./base.yaml]",
        "adapters:",
        "  markdownlint:",
        "    rules:",
        "      MD013: error",
      ],
      "doc.md": [longLine],
    });
    const reenabled = await lintProject({ cwd: reenableDir });
    expect(reenabled.failed).toBe(true);
    expect(reenabled.findings.map((f) => [f.ruleId, f.severity])).toEqual([
      ["markdownlint/MD013", "error"],
    ]);

    const escalateDir = await configDir({
      "base.yaml": [
        "version: 1",
        "discovery: walk",
        "ignore: [.xlinter.yaml, base.yaml]",
        "adapters:",
        "  markdownlint:",
        "    rules:",
        "      md013: warn",
        '      md041: "off"',
      ],
      ".xlinter.yaml": [
        "version: 1",
        "extends: [./base.yaml]",
        "adapters:",
        "  markdownlint:",
        "    rules:",
        "      MD013: error",
      ],
      "doc.md": [longLine],
    });
    const escalated = await lintProject({ cwd: escalateDir });
    expect(escalated.failed).toBe(true);
    expect(escalated.findings.map((f) => [f.ruleId, f.severity])).toEqual([
      ["markdownlint/MD013", "error"],
    ]);
  });
});

describe("lintProject rules filter", () => {
  const notFound = (id: string, file: string) => ({
    message: `no enabled rule instance "${id}" in the resolved config`,
    file,
  });

  async function rejection(promise: Promise<unknown>): Promise<XlinterConfigError> {
    const error: unknown = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    return error as XlinterConfigError;
  }

  it("rejects ids with no instance, one detail each, in order and once", async () => {
    const cwd = path.join(reposDir, "clean");
    const file = configOf("clean");
    const error = await rejection(
      lintProject({ cwd, rulesFilter: ["no-such-a", "local/doc-names", "no-such-b", "no-such-a"] }),
    );
    expect(error.details).toEqual([notFound("no-such-a", file), notFound("no-such-b", file)]);
  });

  it("rejects an id whose instance a later layer turned off", async () => {
    const cwd = await configDir({
      "base.yaml": [
        "version: 1",
        "discovery: walk",
        "rules:",
        "  docs:",
        "    type: file-name",
        '    pattern: "^x$"',
      ],
      ".xlinter.yaml": ["version: 1", "discovery: walk", "extends: [./base.yaml]", "rules:", "  docs: off"],
    });
    const error = await rejection(lintProject({ cwd, rulesFilter: ["local/docs"] }));
    expect(error.details).toEqual([notFound("local/docs", path.join(cwd, ".xlinter.yaml"))]);
  });

  it("checks the ids before loading plugins", async () => {
    const cwd = await configDir({
      ".xlinter.yaml": ["version: 1", "discovery: walk", "plugins: [./missing.js]"],
    });
    const error = await rejection(lintProject({ cwd, rulesFilter: ["local/x"] }));
    expect(error.details).toEqual([notFound("local/x", path.join(cwd, ".xlinter.yaml"))]);
    // Without the typo the same config fails on the plugin, so the order is what the test shows.
    const pluginError = await rejection(lintProject({ cwd }));
    expect(pluginError.message).toContain('cannot load plugin "./missing.js"');
  });
});

describe("lintProject narrowed runs", () => {
  const cwd = path.join(reposDir, "narrowed");
  const reported = (result: RunResult): string[] =>
    result.findings.map((f) => `${f.ruleId} ${f.locator.file}: ${f.message}`);
  const outcomes = (result: RunResult): Record<string, string> =>
    Object.fromEntries(
      result.instances.map((i) => [i.ruleId, i.reason ? `${i.outcome} (${i.reason})` : i.outcome]),
    );
  const unindexed = "local/index docs/gamma.md: docs/gamma.md is not linked from docs/index.md";
  const deadLink = "local/index docs/index.md: docs/index.md links to docs/gone.md, which is not among the instance's targets";
  const channel =
    "local/channel app.yaml: left value does not equal the declared right value (relation: eq)";
  const notInPaths = "na (no targets in the lint paths)";

  it("a full run reports the fixture's three findings and honors its exemption", async () => {
    const result = await lintProject({ cwd });
    expect(reported(result)).toEqual([channel, unindexed, deadLink]);
    expect(result.notes.map((n) => n.message)).toEqual([
      expect.stringContaining("exempted: AGENTS.md has no sibling CLAUDE.md"),
    ]);
  });

  it("an index sees its whole scope when one indexed file is named", async () => {
    const result = await lintProject({ cwd, paths: ["docs/alpha.md"] });
    expect(reported(result)).toEqual([]);
    expect(result.failed).toBe(false);
    // data-names has onEmpty: error, but it has targets outside the paths, so it is n/a.
    expect(outcomes(result)).toEqual({
      "local/pairing": notInPaths,
      "local/names": "pass",
      "local/index": "pass",
      "local/version": notInPaths,
      "local/channel": notInPaths,
      "local/data-names": notInPaths,
    });
  });

  it("a named file reports what the whole set finds wrong with it", async () => {
    const result = await lintProject({ cwd, paths: ["docs/gamma.md"] });
    expect(reported(result)).toEqual([unindexed]);
  });

  it("a named index reports only its dead links, not the files outside the paths", async () => {
    const result = await lintProject({ cwd, paths: ["docs/index.md"] });
    expect(reported(result)).toEqual([deadLink]);
  });

  it("a named directory neither reports nor audits the exemption outside it", async () => {
    const result = await lintProject({ cwd, paths: ["docs"] });
    expect(reported(result)).toEqual([unindexed, deadLink]);
    expect(result.summary.exemptionErrors).toBe(0);
    expect(result.notes).toEqual([]);
  });

  it("a cross-file relation reads its other side when one side is named", async () => {
    const result = await lintProject({ cwd, paths: ["app.yaml"] });
    expect(reported(result)).toEqual([channel]);
    expect(outcomes(result)["local/version"]).toBe("pass");
  });

  it("a finding located outside the paths is left to a full run", async () => {
    // The channel mismatch is reported on the left side, app.yaml, even when release.json changed.
    const result = await lintProject({ cwd, paths: ["release.json"] });
    expect(reported(result)).toEqual([]);
    expect(outcomes(result)["local/channel"]).toBe("pass");
  });

  it("a rules filter audits only the exemptions of the rules it runs", async () => {
    const result = await lintProject({ cwd, rulesFilter: ["local/names"] });
    expect(result.findings).toEqual([]);
    expect(result.failed).toBe(false);
  });

  it("still audits an exemption whose rule and file the run covers", async () => {
    const stale = path.join(reposDir, "exemptions-stale");
    for (const opts of [
      { paths: ["AGENTS.md"] },
      { rulesFilter: ["local/pairing"] },
      { paths: ["."], rulesFilter: ["local/pairing"] },
    ]) {
      const result = await lintProject({ cwd: stale, ...opts });
      expect(result.findings).toEqual([
        expect.objectContaining({
          ruleType: "exemptions",
          locator: { file: "AGENTS.md" },
          message: expect.stringContaining("suppressed nothing"),
        }),
      ]);
    }
  });

  it("audits an exemption for a missing rule only when its file is named", async () => {
    const dir = await configDir({
      ".xlinter.yaml": [
        "version: 1",
        "discovery: walk",
        "ignore: [.xlinter.yaml]",
        "rules:",
        "  names:",
        "    type: file-name",
        '    targets: { include: ["*.md"] }',
        '    pattern: "^[a-z]+\\\\.md$"',
        "exemptions:",
        "  - { rule: local/gone, file: a.md, reason: the rule was removed }",
      ],
      "a.md": ["# a"],
      "b.md": ["# b"],
    });
    const named = await lintProject({ cwd: dir, paths: ["a.md"] });
    expect(reported(named)).toEqual([
      'local/gone a.md: stale exemption: no rule instance "local/gone" ran',
    ]);
    const other = await lintProject({ cwd: dir, paths: ["b.md"] });
    expect(other.findings).toEqual([]);
  });

  it("still reports an instance whose scope matches nothing at all", async () => {
    const dir = await configDir({
      ".xlinter.yaml": [
        "version: 1",
        "discovery: walk",
        "ignore: [.xlinter.yaml]",
        "rules:",
        "  rotted:",
        "    type: file-name",
        "    onEmpty: error",
        '    targets: { include: ["nowhere/*.md"] }',
        '    pattern: "^x$"',
      ],
      "a.md": ["# a"],
    });
    const result = await lintProject({ cwd: dir, paths: ["a.md"] });
    expect(reported(result)).toEqual([
      "local/rotted .: no targets matched this rule instance — its scope may have rotted",
    ]);
  });

  it("an exemption counts what it suppresses in a root outside the paths", async () => {
    // Both roots have AGENTS.md; only root one lacks CLAUDE.md, and the paths name root two.
    const roots = path.join(reposDir, "narrowed-roots");
    expect((await lintProject({ cwd: roots })).findings).toEqual([]);
    const result = await lintProject({ cwd: roots, paths: ["two"] });
    expect(result.findings).toEqual([]);
    expect(result.notes).toEqual([]);
    expect(result.instances.map((i) => [i.outcome, i.reason])).toEqual([
      ["na", "no targets in the lint paths"],
      ["pass", undefined],
    ]);
  });

  for (const [type, ruleOpts, badYaml, goodYaml] of [
    ["nodes", { parse: "yaml", select: "$", assert: [{ path: "$.port", required: true, eq: 80 }] }, "port: 81", "port: 80"],
    ["node-table", { parse: "yaml", select: "$.items[*]", key: "$.name", rows: { web: { port: { eq: 80 } } } }, "items:\n  - name: web\n    port: 81", "items:\n  - name: web\n    port: 80"],
    ["forbidden-tokens", { parse: "yaml", select: "$", tokens: ["secret"] }, "value: secret", "value: public"],
  ] as const) {
    it(`${type}: out-of-path malformed file does not abort checking in-path targets`, async () => {
      const dir = await configDir({
        ".xlinter.yaml": [JSON.stringify({
          version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
          rules: { probe: { type, severity: "warn", targets: { include: ["*.yaml"] }, ...ruleOpts } },
        })],
        "a-broken.yaml": ["port: [bad"],
        "z-bad.yaml": [badYaml],
        "z-good.yaml": [goodYaml],
      });

      const bad = await lintProject({ cwd: dir, paths: ["z-bad.yaml"], failOn: "warn" });
      expect(bad.failed).toBe(true);
      expect(bad.findings).toEqual([
        expect.objectContaining({ ruleType: type, severity: "warn", locator: expect.objectContaining({ file: "z-bad.yaml" }) }),
      ]);
      expect(bad.instances[0]?.targetsMatched).toBe(1);

      const good = await lintProject({ cwd: dir, paths: ["z-good.yaml"] });
      expect(good.failed).toBe(false);
      expect(good.findings).toEqual([]);

      const full = await lintProject({ cwd: dir });
      expect(full.failed).toBe(true);
      expect(full.findings).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "parse-error", severity: "error", locator: expect.objectContaining({ file: "a-broken.yaml" }) }),
        expect.objectContaining({ severity: "warn", locator: expect.objectContaining({ file: "z-bad.yaml" }) }),
      ]));
    });
  }

  it("cross-file: out-of-path parse abort fails at root instead of false-passing in-path file", async () => {
    const dir = await configDir({
      ".xlinter.yaml": [JSON.stringify({
        version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
        rules: {
          ver: {
            type: "cross-file", targets: { include: ["app.yaml", "release.json"] },
            left: { file: "app.yaml", parse: "yaml", value: "$.version" },
            right: { file: "release.json", parse: "json", value: "$.version" },
            relation: "eq",
          },
        },
      })],
      "app.yaml": ["version: [also-broken"],
      "release.json": ["{ bad json"],
    });

    const leftOnly = await lintProject({ cwd: dir, paths: ["app.yaml"] });
    expect(leftOnly.failed).toBe(true);
    expect(leftOnly.findings).toEqual([expect.objectContaining({
      ruleId: "local/ver", kind: "parse-error", severity: "error",
      locator: { file: "." }, message: expect.stringContaining("release.json"),
    })]);

    const rightOnly = await lintProject({ cwd: dir, paths: ["release.json"] });
    expect(rightOnly.failed).toBe(true);
    expect(rightOnly.findings).toEqual([expect.objectContaining({
      ruleId: "local/ver", kind: "parse-error", severity: "error",
      locator: expect.objectContaining({ file: "release.json" }),
    })]);
  });

  it.each([
    ["missing", undefined, "is not among this instance's targets", false],
    ["empty", '{"different":"1"}', "right value matched nothing", false],
    ["ambiguous", '{"version":["1","2"]}', "right value ambiguous", false],
    ["malformed", "{ bad json", "cannot parse target", false],
    ["valid", '{"version":"1"}', undefined, false],
    ["exempted", '{"different":"1"}', undefined, true],
  ] as const)("cross-file: narrowed run, %s declaration", async (_case, right, problem, exempt) => {
    const config = JSON.stringify({
      version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
      rules: {
        ver: {
          type: "cross-file",
          left: { file: "app.yaml", parse: "yaml", value: "$.version" },
          right: { file: "release.json", parse: "json", value: "$.version" },
          relation: "eq",
        },
      },
      ...(exempt ? { exemptions: [{ rule: "local/ver", file: "release.json", reason: "legacy" }] } : {}),
    });
    const dir = await configDir({
      ".xlinter.yaml": [config],
      "app.yaml": [problem ? "version: [" : 'version: "1"'],
      "README.md": ["# Unrelated"],
      ...(right === undefined ? {} : { "release.json": [right] }),
    });

    const full = await lintProject({ cwd: dir });
    const leftOnly = await lintProject({ cwd: dir, paths: ["app.yaml"] });
    const unrelated = await lintProject({ cwd: dir, paths: ["README.md"] });
    expect(leftOnly.failed).toBe(problem !== undefined);
    expect(unrelated.findings).toEqual([]);
    expect(unrelated.instances[0]).toMatchObject({ outcome: "pass", targetsMatched: 1 });
    if (problem) {
      expect(leftOnly.findings).toEqual([expect.objectContaining({
        locator: { file: "." }, message: expect.stringContaining(problem),
      })]);
      expect(leftOnly.findings[0]?.message).toContain("release.json");
      expect(full.findings).toEqual([expect.objectContaining({
        locator: expect.objectContaining({ file: "release.json" }),
        message: expect.stringContaining(problem),
      })]);
    } else {
      expect(leftOnly.findings).toEqual([]);
      expect(full.failed).toBe(false);
      if (exempt) expect(full.notes[0]?.locator?.file).toBe("release.json");
      // The exemption's note is the only sign that app.yaml was not compared.
      expect(leftOnly.notes).toEqual(full.notes);
    }
    expect(unrelated.notes).toEqual([]);
    if (right === undefined) {
      const rightOnlyDir = await configDir({
        ".xlinter.yaml": [config],
        "release.json": ['{"version":"1"}'],
      });
      const rightOnly = await lintProject({ cwd: rightOnlyDir, paths: ["release.json"] });
      expect(rightOnly.failed).toBe(true);
      expect(rightOnly.findings).toEqual([expect.objectContaining({
        locator: { file: "." }, message: expect.stringContaining("app.yaml"),
      })]);
    }
  });

  it("cross-file: a malformed left file fails the right file but no unrelated one", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        rules: {
          ver: {
            type: "cross-file",
            left: { file: "app.yaml", parse: "yaml", value: "$.version" },
            right: { file: "release.json", parse: "json", value: "$.version" },
            relation: "eq",
          },
        },
      }),
      "app.yaml": ["version: ["],
      "release.json": ['{"version":"1"}'],
      "README.md": ["# Unrelated"],
    });
    const right = await lintProject({ cwd: dir, paths: ["release.json"] });
    expect(right.findings).toEqual([expect.objectContaining({
      kind: "parse-error", locator: { file: "." }, message: expect.stringContaining("app.yaml"),
    })]);
    const left = await lintProject({ cwd: dir, paths: ["app.yaml"] });
    expect(left.findings).toEqual([expect.objectContaining({
      kind: "parse-error", locator: expect.objectContaining({ file: "app.yaml" }),
    })]);
    const unrelated = await lintProject({ cwd: dir, paths: ["README.md"] });
    expect(unrelated.findings).toEqual([]);
  });

  describe("index-completeness without its index", () => {
    const rule = {
      type: "index-completeness",
      targets: { include: ["docs/", "notes/"] },
      index: "docs/index.md",
      scope: { include: ["docs/*.md"], exclude: ["docs/draft.md"] },
    };
    const pages = {
      "docs/alpha.md": ["# Alpha"],
      "docs/beta.md": ["# Beta"],
      "docs/draft.md": ["# Draft"],
      "notes/log.md": ["# Log"],
    };
    const notFound = "index file docs/index.md not found among the instance's targets";

    it.each(["both", "files-to-index"])("%s: fails each page that depends on it, and nothing else", async (direction) => {
      const dir = await configDir({
        ".xlinter.yaml": walkConfig({ rules: { index: { ...rule, direction } } }),
        ...pages,
      });
      expect(reported(await lintProject({ cwd: dir }))).toEqual([
        `local/index docs/index.md: ${notFound}`,
      ]);
      for (const page of ["docs/alpha.md", "docs/beta.md"]) {
        const result = await lintProject({ cwd: dir, paths: [page] });
        expect(result.findings).toEqual([expect.objectContaining({
          ruleId: "local/index", kind: "absence", severity: "error", locator: { file: "." },
          message: `stopped at docs/index.md and may not have checked every target in the lint paths: ${notFound}`,
        })]);
        expect(result.instances[0]).toMatchObject({ outcome: "error", targetsMatched: 1 });
      }
      // Neither file is in the index's scope, so the missing index does not keep it unchecked.
      for (const other of ["docs/draft.md", "notes/log.md"]) {
        const result = await lintProject({ cwd: dir, paths: [other] });
        expect(result.findings).toEqual([]);
        expect(result.instances[0]).toMatchObject({ outcome: "pass", targetsMatched: 1 });
      }
    });

    it("fails the page when the index exists outside the instance's targets", async () => {
      const dir = await configDir({
        ".xlinter.yaml": walkConfig({ rules: { index: { ...rule, index: "INDEX.md" } } }),
        "INDEX.md": ["[alpha](docs/alpha.md)"],
        ...pages,
      });
      const page = await lintProject({ cwd: dir, paths: ["docs/alpha.md"] });
      expect(page.findings).toEqual([expect.objectContaining({
        locator: { file: "." }, message: expect.stringContaining("index file INDEX.md not found"),
      })]);
    });

    it("leaves a page alone when only the index's links are checked", async () => {
      const dir = await configDir({
        ".xlinter.yaml": walkConfig({ rules: { index: { ...rule, direction: "index-to-files" } } }),
        ...pages,
      });
      const page = await lintProject({ cwd: dir, paths: ["docs/alpha.md"] });
      expect(page.findings).toEqual([]);
    });

    it("notes an exempted index for a page that depends on it", async () => {
      const dir = await configDir({
        ".xlinter.yaml": walkConfig({
          rules: { index: rule },
          exemptions: [{ rule: "local/index", file: "docs/index.md", reason: "not written yet" }],
        }),
        ...pages,
      });
      const page = await lintProject({ cwd: dir, paths: ["docs/alpha.md"] });
      expect(page.findings).toEqual([]);
      expect(page.notes.map((n) => n.message)).toEqual([`exempted: ${notFound} (not written yet)`]);
      const other = await lintProject({ cwd: dir, paths: ["notes/log.md"] });
      expect(other.notes).toEqual([]);
    });
  });

  it.each([
    ["throws", 'throw new Error("boom");', "unobservable", "boom"],
    [
      "reports at the root",
      'ctx.report({ kind: "other", message: "the set is wrong", locator: { file: "." } });',
      "other",
      "the set is wrong",
    ],
  ])("plugin: a rule that %s fails a narrowed run", async (_case, check, kind, message) => {
    const dir = await configDir({
      "pack.mjs": probePack(check),
      ".xlinter.yaml": walkConfig({ plugins: ["./pack.mjs"], rules: { probe: { type: "probe" } } }),
      "a.txt": ["a"],
      "b.txt": ["b"],
    });
    const result = await lintProject({ cwd: dir, paths: ["a.txt"] });
    expect(result.failed).toBe(true);
    expect(result.findings).toEqual([expect.objectContaining({
      kind, locator: { file: "." }, message: expect.stringContaining(message),
    })]);
  });

  it("plugin: a parse abort after the named file does not claim the file was unchecked", async () => {
    const dir = await configDir({
      "pack.mjs": probePack(
        'for (const t of ctx.targets) { await ctx.readDoc(t, "yaml"); ctx.note(`read ${t.relPath}`); }',
      ),
      ".xlinter.yaml": walkConfig({ plugins: ["./pack.mjs"], rules: { probe: { type: "probe" } } }),
      "a-good.yaml": ["port: 80"],
      "z-broken.yaml": ["port: [bad"],
    });
    const result = await lintProject({ cwd: dir, paths: ["a-good.yaml"] });
    expect(result.notes.map((n) => n.message)).toContain("read a-good.yaml");
    expect(result.findings.map((f) => [f.locator.file, f.message])).toEqual([
      [".", expect.stringMatching(/^stopped at z-broken\.yaml:\d+ and may not have checked every target in the lint paths: /)],
    ]);
  });

  it("markdownlint reads only the files in the paths", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({ adapters: { markdownlint: {} } }),
      "clean.md": ["# Clean"],
      "dirty.md": ["# Dirty", "", "#no-space"],
    });
    const clean = await lintProject({ cwd: dir, paths: ["clean.md"] });
    expect(clean.findings).toEqual([]);
    expect(clean.instances[0]?.targetsMatched).toBe(1);
    const dirty = await lintProject({ cwd: dir, paths: ["dirty.md"] });
    expect(dirty.findings.map((f) => [f.ruleId, f.locator.file])).toEqual([
      ["markdownlint/MD018", "dirty.md"],
    ]);
  });

  it.each([["one", "a.md"], ["two", "b.md"]])(
    "audits a stale exemption when only root %s, which holds its file, is named",
    async (root, file) => {
      const dir = await configDir({
        ".xlinter.yaml": walkConfig({
          roots: [{ path: "one" }, { path: "two" }],
          rules: { names: { type: "file-name", pattern: "^[a-z]+\\.md$" } },
          exemptions: [{ rule: "local/names", file, reason: "left over" }],
        }),
        "one/a.md": ["# a"],
        "two/b.md": ["# b"],
      });
      const result = await lintProject({ cwd: dir, paths: [root] });
      expect(reported(result)).toEqual([
        expect.stringContaining(`local/names ${file}: exemption for local/names on ${file} suppressed nothing`),
      ]);
      expect(result.findings[0]).not.toHaveProperty("root");
    },
  );

  it("lints every path of a file list", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        rules: {
          names: { type: "file-name", targets: { include: ["*.md"] }, pattern: "^[a-z]+\\.md$" },
          ver: {
            type: "cross-file",
            left: { file: "z-app.yaml", parse: "yaml", value: "$.version" },
            right: { file: "release.json", parse: "json", value: "$.version" },
            relation: "eq",
          },
        },
      }),
      "good.md": ["# good"],
      "BAD.md": ["# bad"],
      "OTHER.md": ["# outside the list"],
      "z-app.yaml": ['version: "1"'],
    });
    const paths = ["good.md", "BAD.md", "z-app.yaml"];
    for (const list of [paths, paths.toReversed()]) {
      const result = await lintProject({ cwd: dir, paths: list });
      expect(result.findings.map((f) => [f.ruleId, f.locator.file])).toEqual([
        ["local/ver", "."],
        ["local/names", "BAD.md"],
      ]);
    }
  });

  it("plugin: uncaught out-of-path DocParseError fails at root instead of false-passing", async () => {
    const dir = await configDir({
      "pack.mjs": [
        'export const rules = [{ type: "parse-all", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r", onUnobservable: "error", aliases: ["parse-all"], optionsSchema: { safeParse: (v) => ({ success: true, data: v }) } }, async check(ctx) { for (const t of ctx.targets) await ctx.readDoc(t, "yaml"); } }];',
      ],
      ".xlinter.yaml": [JSON.stringify({
        version: 1, discovery: "walk", plugins: ["./pack.mjs"], ignore: [".xlinter.yaml", "pack.mjs"],
        rules: { probe: { type: "parse-all", targets: { include: ["*.yaml"] } } },
      })],
      "a-broken.yaml": ["port: [bad"],
      "z-good.yaml": ["port: 80"],
    });

    const result = await lintProject({ cwd: dir, paths: ["z-good.yaml"] });
    expect(result.failed).toBe(true);
    expect(result.findings).toEqual([expect.objectContaining({
      ruleId: "local/probe", kind: "parse-error", severity: "error",
      locator: { file: "." }, message: expect.stringContaining("a-broken.yaml"),
    })]);
  });

  it("canonicalizes symlinked directory prefixes while keeping file/symlink basenames lexical", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "xlinter-symlink-"));
    fixtureDirs.push(base);
    const realRepo = path.join(base, "real-repo");
    const linkRepo = path.join(base, "link-repo");
    const externalFile = path.join(base, "external.md");
    await mkdir(realRepo);
    await writeFile(externalFile, "# external\n");
    await writeFile(path.join(realRepo, ".xlinter.yaml"), JSON.stringify({
      version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
      rules: { names: { type: "file-name", onEmpty: "error", targets: { include: ["*.md"] }, pattern: "^[a-z-]+\\.md$" } },
    }));
    await writeFile(path.join(realRepo, "BAD.md"), "# bad\n");
    await symlink(externalFile, path.join(realRepo, "live-link.md"));
    await symlink("no-such-target.md", path.join(realRepo, "dangling-link.md"));
    await symlink(realRepo, linkRepo);

    for (const dirArg of [realRepo, linkRepo]) {
      const byDir = await lintProject({ cwd: dirArg, paths: [dirArg] });
      expect(byDir.failed).toBe(true);
      expect(reported(byDir)).toEqual(['local/names BAD.md: file name "BAD.md" does not match the required pattern']);
      expect(byDir.instances[0]?.targetsMatched).toBe(3);
    }

    const byFile = await lintProject({ cwd: linkRepo, paths: [path.join(linkRepo, "BAD.md")] });
    expect(byFile.failed).toBe(true);
    expect(byFile.instances[0]?.targetsMatched).toBe(1);

    for (const link of ["live-link.md", "dangling-link.md"]) {
      const res = await lintProject({ cwd: linkRepo, paths: [link] });
      expect(res.failed).toBe(false);
      expect(res.instances[0]).toMatchObject({ outcome: "pass", targetsMatched: 1 });
    }
  });

  it("filters out-of-path findings even when a rule instance matches zero targets", async () => {
    const dir = await configDir({
      ".xlinter.yaml": [JSON.stringify({
        version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
        rules: {
          index: { type: "index-completeness", targets: { include: ["docs/*.md"] }, index: "docs/index.md", scope: { include: ["docs/*.md"] } },
          ver: {
            type: "cross-file", targets: { include: ["app.yaml", "release.json"] },
            left: { file: "app.yaml", parse: "yaml", value: "$.version" },
            right: { file: "release.json", parse: "json", value: "$.version" },
            relation: "eq",
          },
        },
      })],
      "README.md": ["# Readme"],
    });
    await mkdir(path.join(dir, "docs"));

    const unrelated = await lintProject({ cwd: dir, paths: ["README.md"] });
    expect(unrelated.failed).toBe(false);
    expect(unrelated.findings).toEqual([]);
    expect(outcomes(unrelated)).toEqual({ "local/index": "na (no targets matched)", "local/ver": "na (no targets matched)" });

    const inDocs = await lintProject({ cwd: dir, paths: ["docs"] });
    expect(inDocs.failed).toBe(true);
    expect(reported(inDocs)).toEqual(["local/index docs/index.md: index file docs/index.md not found among the instance's targets"]);
  });

  it("skips running an instance with no targets in the lint paths when no audited exemption names it", async () => {
    const dir = await configDir({
      "pack.mjs": [
        'import { writeFileSync } from "node:fs"; import path from "node:path";',
        'export const rules = [{ type: "spy-rule", meta: { summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r", onUnobservable: "error", aliases: ["spy-rule"], optionsSchema: { safeParse: (v) => ({ success: true, data: v }) } }, check(ctx) { writeFileSync(path.join(ctx.root.absPath, "ran.marker"), "1"); } }];',
      ],
      ".xlinter.yaml": [JSON.stringify({
        version: 1, discovery: "walk", plugins: ["./pack.mjs"], ignore: [".xlinter.yaml", "pack.mjs", "ran.marker"],
        rules: { spy: { type: "spy-rule", targets: { include: ["*.yaml"] } } },
      })],
      "a.yaml": ["ok: true"],
      "README.md": ["# Readme"],
    });
    const marker = path.join(dir, "ran.marker");

    const skipped = await lintProject({ cwd: dir, paths: ["README.md"] });
    expect(skipped.failed).toBe(false);
    expect(outcomes(skipped)).toEqual({ "local/spy": notInPaths });
    expect(existsSync(marker)).toBe(false);

    const ran = await lintProject({ cwd: dir, paths: ["a.yaml"] });
    expect(ran.failed).toBe(false);
    expect(outcomes(ran)).toEqual({ "local/spy": "pass" });
    expect(existsSync(marker)).toBe(true);
  });

  it("selects targets through a directory symlink inside a root", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        rules: {
          tokens: { type: "forbidden-tokens", targets: { include: ["docs/*.md"] }, tokens: ["BAD"] },
          names: { type: "file-name", targets: { include: ["docs-link"] }, pattern: "^[a-z]+$" },
        },
      }),
      "docs/alpha.md": ["BAD"],
      "other/beta.md": ["BAD"],
    });
    await symlink("docs", path.join(dir, "docs-link"));

    const byLink = await lintProject({ cwd: dir, paths: ["docs-link"] });
    expect(byLink.failed).toBe(true);
    expect(reported(byLink)).toEqual([
      'local/names docs-link: file name "docs-link" does not match the required pattern',
      'local/tokens docs/alpha.md: forbidden token "BAD" found',
    ]);
    expect(byLink.instances.find((i) => i.ruleId === "local/tokens")).toMatchObject({
      outcome: "error",
      targetsMatched: 1,
    });
  });

  it("selects targets through a symlinked root regardless of root order", async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-two-roots-")));
    fixtureDirs.push(base);
    await mkdir(path.join(base, "real", "docs"), { recursive: true });
    await writeFile(path.join(base, "real", "docs", "alpha.md"), "BAD\n");
    await symlink("docs", path.join(base, "real", "docs-link"));
    await symlink("real", path.join(base, "linked"));
    await symlink("real", path.join(base, "linked-two"));

    const rules = {
      tokens: { type: "forbidden-tokens", targets: { include: ["docs/*.md"] }, tokens: ["BAD"] },
    };

    for (const [roots, arg] of [
      [[{ path: "real" }, { path: "linked" }], "linked"],
      [[{ path: "real" }, { path: "linked" }], "linked/docs/alpha.md"],
      [[{ path: "linked" }, { path: "real" }], "real"],
      [[{ path: "linked" }, { path: "linked-two" }], "linked-two"],
      [[{ path: "linked" }], "linked/docs-link"],
    ] as const) {
      await writeFile(
        path.join(base, ".xlinter.yaml"),
        JSON.stringify({ version: 1, discovery: "walk", roots, rules }),
      );
      const res = await lintProject({ cwd: base, paths: [arg] });
      expect(res.failed).toBe(true);
      expect(res.instances.map((i) => [i.root, i.targetsMatched])).toEqual([[roots[0].path, 1]]);
      expect(reported(res)).toEqual(['local/tokens docs/alpha.md: forbidden token "BAD" found']);
    }
  });

  it("handles letter case and Unicode normalization according to the volume", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        rules: {
          tokens: {
            type: "forbidden-tokens",
            targets: { include: ["docs/*.md"], exclude: ["docs/dangling.md"] },
            tokens: ["BAD"],
          },
          names: { type: "file-name", targets: { include: ["docs/*.md", "docs-link"] }, pattern: "^[a-z-]+\\.md$" },
        },
      }),
      "docs/alpha.md": ["BAD"],
    });
    const external = path.join(dir, "external.txt");
    await writeFile(external, "ok\n");
    await symlink("docs", path.join(dir, "docs-link"));
    await symlink(external, path.join(dir, "docs", "link.md"));
    await symlink("missing.md", path.join(dir, "docs", "dangling.md"));

    const caseInsensitive = await lstat(path.join(dir, "docs", "ALPHA.md")).then(
      () => true,
      () => false,
    );
    if (caseInsensitive) {
      const upperFile = await lintProject({ cwd: dir, paths: ["docs/ALPHA.md"] });
      expect(reported(upperFile)).toEqual(['local/tokens docs/alpha.md: forbidden token "BAD" found']);

      const upperDirLink = await lintProject({ cwd: dir, paths: ["DOCS-LINK"] });
      expect(reported(upperDirLink)).toContain('local/tokens docs/alpha.md: forbidden token "BAD" found');
      expect(reported(upperDirLink)).toContain(
        'local/names docs-link: file name "docs-link" does not match the required pattern',
      );

      for (const upperLink of ["docs/LINK.md", "docs/DANGLING.md"]) {
        const res = await lintProject({ cwd: dir, paths: [upperLink] });
        expect(res.instances.find((i) => i.ruleId === "local/names")).toMatchObject({
          outcome: "pass",
          targetsMatched: 1,
        });
      }

      const nfc = "caf\u00e9.md";
      const nfd = "cafe\u0301.md";
      await writeFile(path.join(dir, "docs", nfc), "BAD\n");
      const diskNames = await readdir(path.join(dir, "docs"));
      const alt = diskNames.includes(nfd) ? nfc : nfd;
      if (await lstat(path.join(dir, "docs", alt)).then(() => true, () => false)) {
        const res = await lintProject({ cwd: dir, paths: [`docs/${alt}`] });
        expect(res.failed).toBe(true);
        expect(res.instances.find((i) => i.ruleId === "local/tokens")?.targetsMatched).toBe(1);
      }
    } else {
      await writeFile(path.join(dir, "docs", "ALPHA.md"), "ok\n");
      const upperOnly = await lintProject({ cwd: dir, paths: ["docs/ALPHA.md"] });
      expect(upperOnly.instances.find((i) => i.ruleId === "local/tokens")).toMatchObject({
        outcome: "pass",
        targetsMatched: 1,
      });
    }
  });

  it("reports findings once per root with independent rollups across multiple roots", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        roots: [{ path: "a" }, { path: "b" }],
        rules: {
          names: { type: "file-name", pattern: "^[a-z-]+\\.md$" },
        },
      }),
      "a/Bad_A.md": ["# x"],
      "b/good.md": ["# x"],
    });

    const result = await lintProject({ cwd: dir });
    expect(result.failed).toBe(true);
    expect(reported(result)).toEqual([
      'local/names Bad_A.md: file name "Bad_A.md" does not match the required pattern',
    ]);
    expect(result.findings[0]?.root).toBe("a");
    expect(result.instances).toEqual([
      {
        ruleId: "local/names",
        ruleType: "file-name",
        root: "a",
        outcome: "error",
        findingCount: 1,
        targetsMatched: 1,
      },
      {
        ruleId: "local/names",
        ruleType: "file-name",
        root: "b",
        outcome: "pass",
        findingCount: 0,
        targetsMatched: 1,
      },
    ]);
    expect(result.summary).toMatchObject({
      errors: 1,
      warns: 0,
      notes: 0,
      instances: 2,
      pass: 1,
      na: 0,
      skipped: 0,
    });
  });

  it("reports markdownlint findings once with independent per-root rollups", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        roots: [{ path: "a" }, { path: "b" }],
        adapters: { markdownlint: {} },
      }),
      "a/dirty.md": ["# Dirty", "", "#no-space"],
      "b/clean.md": ["# Clean"],
    });

    const result = await lintProject({ cwd: dir });
    expect(result.failed).toBe(true);
    expect(result.findings.map((f) => [f.root, f.ruleId, f.locator.file])).toEqual([
      ["a", "markdownlint/MD018", "dirty.md"],
    ]);
    expect(result.instances).toEqual([
      {
        ruleId: "markdownlint",
        ruleType: "markdownlint",
        root: "a",
        outcome: "error",
        findingCount: 1,
        targetsMatched: 1,
      },
      {
        ruleId: "markdownlint",
        ruleType: "markdownlint",
        root: "b",
        outcome: "pass",
        findingCount: 0,
        targetsMatched: 1,
      },
    ]);
    expect(result.summary).toMatchObject({ errors: 1, warns: 0, instances: 2, pass: 1 });
  });

  it("isolates onEmpty error guards across roots", async () => {
    const dir = await configDir({
      ".xlinter.yaml": walkConfig({
        roots: [{ path: "empty" }, { path: "matched" }],
        rules: {
          names: {
            type: "file-name",
            onEmpty: "error",
            targets: { include: ["*.md"] },
            pattern: "^[a-z]+\\.md$",
          },
        },
      }),
      "empty/notes.txt": ["ok"],
      "matched/good.md": ["# ok"],
    });

    const result = await lintProject({ cwd: dir });
    expect(result.failed).toBe(true);
    expect(reported(result)).toEqual([
      "local/names .: no targets matched this rule instance — its scope may have rotted",
    ]);
    expect(result.findings[0]?.root).toBe("empty");
    expect(result.instances.map((i) => [i.root, i.outcome, i.findingCount, i.targetsMatched])).toEqual([
      ["empty", "error", 1, 0],
      ["matched", "pass", 0, 1],
    ]);
    expect(result.summary).toMatchObject({ errors: 1, instances: 2, pass: 1 });
  });

  /** Lint `roots` with a rule that fails on an empty scope and one that notes the root's kind. */
  async function lintRoots(dir: string, roots: { path: string; kind?: string }[]): Promise<RunResult> {
    await writeFile(
      path.join(dir, ".xlinter.yaml"),
      walkConfig({
        plugins: ["./pack.mjs"],
        roots,
        rules: {
          names: {
            type: "file-name",
            onEmpty: "error",
            targets: { include: ["*.md"] },
            pattern: "^[a-z]+\\.md$",
          },
          kind: { type: "./pack.mjs:probe" },
        },
      }).join("\n"),
    );
    return lintProject({ cwd: dir });
  }
  const rootAliasDir = (): Promise<string> =>
    configDir({ "pack.mjs": probePack("ctx.note(ctx.root.kind)"), "a/good.md": ["# ok"] });

  /** One root, named and classified by the first declaration, with nothing reported. */
  function expectOneRoot(result: RunResult, root: string): void {
    expect(result.findings).toEqual([]);
    expect(result.instances.map((i) => [i.ruleId, i.root, i.outcome, i.targetsMatched])).toEqual([
      ["local/names", root, "pass", 1],
      ["local/kind", root, "pass", 1],
    ]);
    expect(result.notes.map((n) => [n.root, n.message])).toEqual([[root, "first"]]);
  }

  it("counts a symlink to an earlier root as that root", async () => {
    const dir = await rootAliasDir();
    await symlink("a", path.join(dir, "link"));

    for (const [first, second] of [["a", "link"], ["link", "a"]] as const) {
      const result = await lintRoots(dir, [
        { path: first, kind: "first" },
        { path: second, kind: "second" },
      ]);
      expectOneRoot(result, first);
    }
  });

  it("counts another letter case of an earlier root as that root", async (ctx) => {
    const dir = await rootAliasDir();
    if (!existsSync(path.join(dir, "A"))) ctx.skip("the file system is case-sensitive");

    for (const [first, second] of [["a", "A"], ["A", "a"]] as const) {
      const result = await lintRoots(dir, [
        { path: first, kind: "first" },
        { path: second, kind: "second" },
      ]);
      expectOneRoot(result, first);
    }
  });

  it("keeps distinct roots, empty ones included, beside a dropped alias", async () => {
    const dir = await rootAliasDir();
    await mkdir(path.join(dir, "b"));
    await writeFile(path.join(dir, "b", "other.md"), "# ok\n");
    await mkdir(path.join(dir, "empty"));
    await symlink("a", path.join(dir, "link"));

    const result = await lintRoots(dir, [
      { path: "a" }, { path: "link" }, { path: "b" }, { path: "empty" },
    ]);
    expect(result.findings.map((f) => [f.ruleId, f.root, f.locator.file])).toEqual([
      ["local/names", "empty", "."],
    ]);
    expect(
      result.instances.filter((i) => i.ruleId === "local/names").map((i) => [i.root, i.outcome]),
    ).toEqual([["a", "pass"], ["b", "pass"], ["empty", "error"]]);
  });

  it("emits a deprecated type-alias note once per instance across multiple roots", async () => {
    const dir = await configDir({
      "pack.mjs": probePack(""),
      ".xlinter.yaml": walkConfig({
        plugins: ["./pack.mjs"],
        roots: [{ path: "a" }, { path: "b" }],
        rules: {
          check: { type: "probe" },
        },
      }),
      "a/one.md": ["# one"],
      "b/two.md": ["# two"],
    });

    const result = await lintProject({ cwd: dir });
    expect(result.failed).toBe(false);
    expect(result.notes).toEqual([
      {
        ruleId: "local/check",
        message: 'rule type "probe" is a deprecated alias of "./pack.mjs:probe"',
      },
    ]);
    expect(result.summary).toMatchObject({ errors: 0, notes: 1, instances: 2, pass: 2 });
  });

  it("preserves out-of-path exemption suppression and filters file notes on a 0-target invocation", async () => {
    const dir = await configDir({
      "pack.mjs": probePack(`
        if (ctx.root.absPath.endsWith("/one") || ctx.root.absPath.endsWith("\\\\one")) {
          ctx.report({ kind: "absence", message: "missing doc", locator: { file: "docs/missing.md" } });
          ctx.note("out-of-path note", { file: "docs/missing.md" });
          ctx.note("root note");
        } else {
          ctx.note("in-path note", { file: "docs/missing.md" });
        }
      `),
      ".xlinter.yaml": walkConfig({
        plugins: ["./pack.mjs"],
        roots: [{ path: "one" }, { path: "two" }],
        rules: {
          probe: { type: "./pack.mjs:probe", targets: { include: ["*.yaml"] } },
        },
        exemptions: [{ rule: "local/probe", file: "docs/missing.md", reason: "legacy" }],
      }),
      "one/keep.txt": ["keep"],
      "two/docs/missing.md": ["# present"],
    });

    const result = await lintProject({ cwd: dir, paths: ["two/docs/missing.md"] });
    expect(result.failed).toBe(false);
    expect(result.findings).toEqual([]);
    expect(result.summary.exemptionErrors).toBe(0);
    expect(result.instances.map((i) => [i.root, i.targetsMatched])).toEqual([
      ["one", 0],
      ["two", 0],
    ]);
    expect(result.notes).toEqual([
      { message: "root note", ruleId: "local/probe", root: "one" },
      {
        message: "in-path note",
        ruleId: "local/probe",
        root: "two",
        locator: { file: "docs/missing.md" },
      },
    ]);
  });
});

describe("readTarget error classification", () => {
  const readerRule = defineRule({
    type: "read-probe",
    meta: {
      summary: "Read first target",
      docs: "https://example.com/read-probe",
      defaultSeverity: "error",
      remediation: "Fix target.",
      optionsSchema: z.unknown(),
    },
    async check(ctx) {
      const target = ctx.targets[0];
      if (target) await ctx.readText(target);
    },
  });
  const root = { absPath: "/repo", kind: "repo" } as const;
  const targets = [{ absPath: "/repo/a.yaml", relPath: "a.yaml", root, nodeType: "file" as const }];
  const entry = {
    id: "local/read-probe",
    type: "read-probe",
    enabled: true,
    onEmpty: "na" as const,
    params: {},
    definedIn: "/repo/.xlinter.yaml",
  };

  it("surfaces a plain Error without .code from Services.fs.readText as an unobservable crash", async () => {
    const base = realServices();
    const inv = await runInstanceForTesting(readerRule, entry, {}, root, targets, {
      ...base,
      fs: {
        ...base.fs,
        readText: () => Promise.reject(new Error("synthetic storage bug")),
      },
    });

    expect(inv.findings).toEqual([
      expect.objectContaining({
        ruleId: "local/read-probe",
        kind: "unobservable",
        severity: "error",
        message: "rule implementation crashed: synthetic storage bug",
        locator: { file: "." },
      }),
    ]);
    expect(inv.internalError?.message).toContain("synthetic storage bug");
  });

  it("downgrades an ErrnoException with .code from Services.fs.readText to a parse-error", async () => {
    const base = realServices();
    const inv = await runInstanceForTesting(readerRule, entry, {}, root, targets, {
      ...base,
      fs: {
        ...base.fs,
        readText: () =>
          Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" })),
      },
    });

    expect(inv.findings).toEqual([
      expect.objectContaining({
        ruleId: "local/read-probe",
        kind: "parse-error",
        severity: "error",
        locator: { file: "a.yaml" },
      }),
    ]);
    expect(inv.internalError).toBeUndefined();
  });
});
