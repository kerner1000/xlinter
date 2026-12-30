import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineRule, lintProject } from "../../src/index.js";
import { filePairingRule } from "../../src/rules/file-pairing/rule.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { listFixtureCases, runFixtureCase, runRuleOnDir } from "../../src/testing/harness.js";

describe("listFixtureCases", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-harness-list-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("ignores stray files inside valid/ and invalid/ and returns only case directories", async () => {
    await mkdir(path.join(dir, "valid", "case-a"), { recursive: true });
    await mkdir(path.join(dir, "valid", "case-b"), { recursive: true });
    await writeFile(path.join(dir, "valid", ".DS_Store"), "");
    await writeFile(path.join(dir, "valid", "README.md"), "# Fixtures\n");

    await mkdir(path.join(dir, "invalid", "bad-a"), { recursive: true });
    await writeFile(path.join(dir, "invalid", ".gitkeep"), "");
    await writeFile(path.join(dir, "invalid", "notes.txt"), "stray file\n");

    const cases = await listFixtureCases(dir);
    expect(cases.valid.toSorted()).toEqual([
      path.join(dir, "valid", "case-a"),
      path.join(dir, "valid", "case-b"),
    ]);
    expect(cases.invalid.toSorted()).toEqual([path.join(dir, "invalid", "bad-a")]);
  });

  it("returns empty arrays when valid/ or invalid/ does not exist", async () => {
    await mkdir(path.join(dir, "valid", "only-valid"), { recursive: true });

    const cases = await listFixtureCases(dir);
    expect(cases.valid).toEqual([path.join(dir, "valid", "only-valid")]);
    expect(cases.invalid).toEqual([]);
  });
});

describe("runRuleOnDir", () => {
  let dir: string;

  const reportEachTarget = defineRule({
    type: "target-probe",
    meta: {
      summary: "Report one finding per matched target",
      docs: "https://example.com/target-probe",
      defaultSeverity: "error",
      remediation: "Inspect the matched target.",
      optionsSchema: z.strictObject({}),
    },
    check(ctx) {
      for (const target of ctx.targets) {
        ctx.report({
          kind: "other",
          locator: { file: target.relPath },
          message: `seen ${target.relPath}`,
        });
      }
    },
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-harness-run-"));
    await mkdir(path.join(dir, "sub"), { recursive: true });
    await writeFile(path.join(dir, "a.md"), "# A\n");
    await writeFile(path.join(dir, "b.md"), "# B\n");
    await writeFile(path.join(dir, "notes.txt"), "plain\n");
    await writeFile(path.join(dir, "sub", "c.md"), "# C\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("requires the missing left sibling by default in directory, fixture and project runs", async () => {
    const options = { left: "missing.md", right: "b.md" };
    const include = ["b.md"];
    await writeFile(path.join(dir, "case.yaml"), JSON.stringify({
      options, include, expected: { outcome: "error", findings: [{ file: "b.md", kind: "absence" }] },
    }));
    await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify({
      version: 1, discovery: "walk",
      rules: { pair: { type: "file-pairing", targets: { include }, ...options } },
    }));

    const fixture = await runFixtureCase(filePairingRule, dir);
    expect(fixture.problems).toEqual([]);
    const project = await lintProject({ cwd: dir });
    const plain = await runRuleOnDir(filePairingRule, dir, options, include);
    for (const result of [project, fixture.result, plain]) {
      expect(result.instances).toMatchObject([{ outcome: "error", targetsMatched: 1 }]);
      expect(result.findings).toMatchObject([{
        kind: "absence", locator: { file: "b.md" }, expected: "missing.md",
      }]);
    }
  });

  it("applies the empty order default for nodes", async () => {
    await writeFile(path.join(dir, "data.yaml"), "a: 1\n");
    const options = { parse: "yaml", select: "$", assert: [{ path: "$.a", eq: 1 }] };
    const check = vi.fn(nodesRule.check);
    const result = await runRuleOnDir({ ...nodesRule, check }, dir, options, ["data.yaml"]);
    expect(check.mock.calls[0]?.[0].options.order).toEqual([]);
    expect(result.instances).toMatchObject([{ outcome: "pass", targetsMatched: 1 }]);
    expect(result.findings).toEqual([]);
  });

  it("transforms raw options exactly once per run and rejects invalid input before checking", async () => {
    const milliseconds = vi.fn((seconds: number) => seconds * 1000);
    const seen: number[] = [];
    const rule = defineRule({
      type: "timer",
      meta: {
        summary: "Check the timeout", docs: new URL(import.meta.url), defaultSeverity: "error",
        remediation: "Set a timeout in seconds.",
        optionsSchema: z.strictObject({ timeout: z.number().transform(milliseconds) }),
      },
      check(ctx) { seen.push(ctx.options.timeout); },
    });
    const options = { timeout: 2 };
    await writeFile(path.join(dir, "case.yaml"), JSON.stringify({ options, expected: {} }));
    await runRuleOnDir(rule, dir, options);
    expect((await runFixtureCase(rule, dir)).problems).toEqual([]);
    await expect(runRuleOnDir(rule, dir, { timeout: "two" })).rejects.toMatchObject({
      name: "XlinterConfigError",
      message: expect.stringMatching(/timer.*timeout/),
      details: [{ path: "timeout" }],
    });
    expect(milliseconds).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([2000, 2000]);
  });

  it("reserves case.yaml for fixture mode and respects directory filters", async () => {
    await writeFile(path.join(dir, "data.yaml"), "a: 1\n");
    await writeFile(path.join(dir, "sub", "case.yaml"), "a: 2\n");
    await writeFile(path.join(dir, "case.yaml"), JSON.stringify({
      include: ["*.yaml"], expected: { outcome: "error", findings: [{ file: "data.yaml" }] },
    }));
    const fixture = await runFixtureCase(reportEachTarget, dir);
    expect(fixture.problems).toEqual([]);
    const files = async (include?: string[], exclude?: string[]) => {
      const result = await runRuleOnDir(reportEachTarget, dir, {}, include, exclude);
      return result.findings.map((f) => f.locator.file).toSorted();
    };
    expect(await files()).toEqual([
      "a.md", "b.md", "case.yaml", "data.yaml", "notes.txt", "sub/c.md", "sub/case.yaml",
    ]);
    expect(await files(["*.yaml"])).toEqual(["case.yaml", "data.yaml", "sub/case.yaml"]);
    expect(await files(["*.yaml"], ["case.yaml"])).toEqual(["data.yaml"]);
  });

  it("visits all discovered files when neither include nor exclude is passed", async () => {
    const result = await runRuleOnDir(reportEachTarget, dir, {});
    expect(result.findings.map((f) => f.locator.file).toSorted()).toEqual([
      "a.md",
      "b.md",
      "notes.txt",
      "sub/c.md",
    ]);
  });

  it("forwards include globs to filter targets", async () => {
    const result = await runRuleOnDir(reportEachTarget, dir, {}, ["**/*.md"]);
    expect(result.findings.map((f) => f.locator.file).toSorted()).toEqual([
      "a.md",
      "b.md",
      "sub/c.md",
    ]);
  });

  it("forwards exclude globs to omit targets", async () => {
    const result = await runRuleOnDir(reportEachTarget, dir, {}, undefined, ["sub/**", "b.md"]);
    expect(result.findings.map((f) => f.locator.file).toSorted()).toEqual(["a.md", "notes.txt"]);
  });

  it("applies include and exclude together", async () => {
    const result = await runRuleOnDir(reportEachTarget, dir, {}, ["**/*.md"], ["b.md"]);
    expect(result.findings.map((f) => f.locator.file).toSorted()).toEqual(["a.md", "sub/c.md"]);
  });
});
