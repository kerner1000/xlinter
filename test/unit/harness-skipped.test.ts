import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRule, type RuleDescriptor } from "../../src/index.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const probe = defineRule<{ skip: boolean }>({
  type: "probe",
  meta: {
    summary: "Marks itself skipped on request",
    docs: "https://example.com/probe",
    defaultSeverity: "error",
    remediation: "Make the probe available.",
    optionsSchema: z.strictObject({ skip: z.boolean() }),
  },
  async check(ctx) {
    if (ctx.options.skip) ctx.markSkipped("probe unavailable");
  },
}) as RuleDescriptor<unknown>;

describe("fixture cases expecting skipped", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-harness-"));
    await writeFile(path.join(dir, "note.txt"), "pending\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function problems(skip: boolean, outcome: string): Promise<string[]> {
    await writeFile(
      path.join(dir, "case.yaml"),
      `options: { skip: ${skip} }\nexpected: { outcome: ${outcome} }\n`,
    );
    return (await runFixtureCase(probe, dir)).problems;
  }

  it("accepts a rule that marks itself skipped", async () => {
    expect(await problems(true, "skipped")).toEqual([]);
  });

  it("rejects a rule that ran", async () => {
    expect(await problems(false, "skipped")).toEqual(["expected outcome skipped, got pass"]);
  });

  it("keeps skipped distinct from na", async () => {
    expect(await problems(true, "na")).toEqual(["expected outcome na, got skipped"]);
  });
});
