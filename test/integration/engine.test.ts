import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { lintProject, XlinterConfigError, type RunResult } from "../../src/index.js";

const reposDir = fileURLToPath(new URL("./repos/", import.meta.url));
const configOf = (repo: string): string => path.join(reposDir, repo, ".xlinter.yaml");
const fixtureDirs: string[] = [];

afterAll(async () => {
  for (const dir of fixtureDirs) await rm(dir, { recursive: true, force: true });
});

/** A temp directory holding `.xlinter.yaml` and, optionally, more config files. */
async function configDir(files: Record<string, string[]>): Promise<string> {
  // Real path: the config loader resolves symlinks, such as macOS's /var -> /private/var.
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-engine-")));
  fixtureDirs.push(dir);
  for (const [name, lines] of Object.entries(files)) {
    await writeFile(path.join(dir, name), [...lines, ""].join("\n"));
  }
  return dir;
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
  const deadLink = "local/index docs/index.md: docs/index.md links to docs/gone.md, which does not exist";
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
    }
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
});
