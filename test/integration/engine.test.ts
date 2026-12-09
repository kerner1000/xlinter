import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { lintProject, XlinterConfigError } from "../../src/index.js";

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
