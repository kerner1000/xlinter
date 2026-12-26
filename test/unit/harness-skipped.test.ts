import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineRule,
  DocParseError,
  UnavailableError,
  type FindingKind,
  type RuleDescriptor,
  type RuleOutcome,
} from "../../src/index.js";
import { runFixtureCase } from "../../src/testing/harness.js";

describe("fixture outcomes and rule crashes", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "xlinter-harness-"));
    await writeFile(path.join(dir, "note.txt"), "pending\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(
    check: RuleDescriptor<unknown>["check"],
    expected: { outcome: RuleOutcome; findings?: readonly { file: string; kind: FindingKind }[] },
    onUnobservable: "skipped" | "error" = "error",
  ) {
    const rule = defineRule({
      type: "probe",
      meta: {
        summary: "Check fixture outcomes",
        docs: "https://example.com/probe",
        defaultSeverity: "error",
        remediation: "Make the probe available.",
        optionsSchema: z.unknown(),
        onUnobservable,
      },
      check,
    });
    await writeFile(path.join(dir, "case.yaml"), JSON.stringify({ expected }));
    return runFixtureCase(rule, dir);
  }

  const skip: RuleDescriptor<unknown>["check"] = (ctx) => ctx.markSkipped("probe unavailable");
  const crash = () => { throw new Error("boom"); };
  const unavailable = () => { throw new UnavailableError("offline"); };
  const unobservable = { outcome: "error", findings: [{ file: ".", kind: "unobservable" }] } as const;
  const diagnostic = expect.stringContaining("internal error in fixture/probe: Error: boom");

  it("accepts a rule that marks itself skipped", async () => {
    expect((await run(skip, { outcome: "skipped" })).problems).toEqual([]);
  });

  it("rejects a rule that ran", async () => {
    const { problems } = await run(() => {}, { outcome: "skipped" });
    expect(problems).toEqual(["expected outcome skipped, got pass"]);
  });

  it("keeps skipped distinct from na", async () => {
    const { problems } = await run(skip, { outcome: "na" });
    expect(problems).toEqual(["expected outcome na, got skipped"]);
  });

  it("fails a matching skipped case on a crash without changing the engine result", async () => {
    const { problems, result } = await run(crash, { outcome: "skipped" }, "skipped");
    expect(result.notes).toEqual([{ ruleId: "fixture/probe", message: diagnostic }]);
    expect(result.instances).toMatchObject([{ outcome: "skipped", reason: "rule crashed: boom" }]);
    expect(result.findings).toEqual([]);
    expect(result.failed).toBe(false);
    expect(problems).toEqual([diagnostic]);
  });

  it("fails even when the expected error matches the crash finding", async () => {
    const { problems, result } = await run(crash, unobservable);
    expect(result.failed).toBe(true);
    expect(result.findings).toMatchObject([{ kind: "unobservable", severity: "error" }]);
    expect(problems).toEqual([diagnostic]);
  });

  it("fails when a matching warning takes precedence over a fail-open crash", async () => {
    const warning = { file: "note.txt", kind: "mismatch" } as const;
    const { problems, result } = await run((ctx) => {
      ctx.report({ severity: "warn", kind: "mismatch", locator: { file: "note.txt" }, message: "wrong" });
      crash();
    }, { outcome: "warn", findings: [warning] }, "skipped");
    expect(result.instances[0]?.outcome).toBe("warn");
    expect(problems).toEqual([diagnostic]);
  });

  it("keeps outcome and finding mismatches alongside the crash", async () => {
    const { problems } = await run(crash, { outcome: "pass" });
    expect(problems).toEqual([
      diagnostic,
      expect.stringContaining("expected outcome pass, got error"),
      expect.stringContaining("unexpected finding: . [unobservable]"),
    ]);
  });

  it("accepts an unavailable capability under either policy", async () => {
    expect((await run(unavailable, { outcome: "skipped" }, "skipped")).problems).toEqual([]);
    expect((await run(unavailable, unobservable)).problems).toEqual([]);
  });

  it("accepts an expected parse error even for a fail-open rule", async () => {
    const { problems } = await run(() => {
      throw new DocParseError("invalid input", "note.txt");
    }, { outcome: "error", findings: [{ file: "note.txt", kind: "parse-error" }] }, "skipped");
    expect(problems).toEqual([]);
  });

  it("allows a rule to use crash-like wording in a note and skip reason", async () => {
    const { problems } = await run((ctx) => {
      ctx.note("internal error in fixture/probe: Error: boom");
      ctx.markSkipped("rule crashed: boom");
    }, { outcome: "skipped" }, "skipped");
    expect(problems).toEqual([]);
  });
});
