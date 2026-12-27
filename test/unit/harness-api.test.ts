import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRule } from "../../src/index.js";
import { listFixtureCases, runRuleOnDir } from "../../src/testing/harness.js";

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
