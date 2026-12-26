import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runRules } from "../../src/cli/commands/rules.js";
import { aggregate, type InvocationResult } from "../../src/engine/aggregate.js";
import { builtinRules } from "../../src/rule/registry.js";
import type { Finding, Note } from "../../src/rule/types.js";

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

function mkInv(extra: Partial<InvocationResult> = {}): InvocationResult {
  return {
    ruleId: "local/r",
    ruleType: "file-name",
    findings: [],
    notes: [],
    targetsMatched: 1,
    onEmpty: "na",
    remediation: "fix it",
    ...extra,
  };
}

describe("large collections without call-stack overflow", () => {
  it("aggregates 200,000 findings in a single invocation", () => {
    const count = 200_000;
    const findings: Finding[] = new Array<Finding>(count);
    for (let i = 0; i < count; i += 1) {
      findings[i] = {
        ruleId: "local/r",
        ruleType: "file-name",
        severity: "error",
        kind: "mismatch",
        message: "bad name",
        locator: { file: "a.md", line: i + 1 },
        remediation: "fix it",
      };
    }

    const result = aggregate([mkInv({ findings })], [], "error");

    expect(result.findings).toHaveLength(count);
    expect(result.findings[0]?.locator.line).toBe(1);
    expect(result.findings[count - 1]?.locator.line).toBe(count);
    expect(result.instances[0]).toMatchObject({ outcome: "error", findingCount: count });
    expect(result.summary).toMatchObject({ errors: count, warns: 0 });
    expect(result.failed).toBe(true);
  });

  it("aggregates 200,000 notes in a single invocation without emitRoot", () => {
    const count = 200_000;
    const notes: Note[] = new Array<Note>(count);
    for (let i = 0; i < count; i += 1) {
      notes[i] = { message: `note ${i}`, ruleId: "local/r" };
    }

    const result = aggregate([mkInv({ notes })], [], "error", { emitRoot: false });

    expect(result.notes).toHaveLength(count);
    expect(result.summary.notes).toBe(count);
    expect(result.notes[0]).toEqual({ message: "note 0", ruleId: "local/r" });
    expect(result.notes[count - 1]).toEqual({ message: `note ${count - 1}`, ruleId: "local/r" });
    expect(result.notes[0]).not.toHaveProperty("root");
  });

  it("aggregates 200,000 notes in a single invocation with emitRoot enabled", () => {
    const count = 200_000;
    const notes: Note[] = new Array<Note>(count);
    for (let i = 0; i < count; i += 1) {
      notes[i] = { message: `note ${i}`, ruleId: "local/r" };
    }

    const result = aggregate([mkInv({ root: "docs", notes })], [], "error", {
      configNotes: [{ message: "run note" }],
      emitRoot: true,
    });

    expect(result.notes).toHaveLength(count + 1);
    expect(result.summary.notes).toBe(count + 1);
    expect(result.notes[0]).toEqual({ message: "run note" });
    expect(result.notes[1]).toEqual({ message: "note 0", ruleId: "local/r", root: "docs" });
    expect(result.notes[count]).toEqual({
      message: `note ${count - 1}`,
      ruleId: "local/r",
      root: "docs",
    });
    expect(notes[0]).not.toHaveProperty("root");
  });

  it("formats human output in runRules for 150,000 plugin rules", async () => {
    const count = 150_000;
    const longType = "very-long-rule-type-name-beyond-default-width";
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-large-rules-"));
    tempDirs.push(dir);
    const configFile = path.join(dir, ".xlinter.yaml");
    await writeFile(configFile, "version: 1\nplugins:\n  - ./many.mjs\n");
    await writeFile(
      path.join(dir, "many.mjs"),
      [
        "const meta = {",
        '  summary: "Generated rule",',
        '  docsFile: "/dev/null",',
        '  defaultSeverity: "warn",',
        '  remediation: "Fix it.",',
        '  onUnobservable: "error",',
        "  optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },",
        "};",
        "const check = () => {};",
        `const rules = new Array(${count});`,
        `for (let i = 0; i < ${count - 1}; i += 1) {`,
        '  rules[i] = { type: `r-${i}`, meta, check };',
        "}",
        `rules[${count - 1}] = { type: ${JSON.stringify(longType)}, meta, check };`,
        "export { rules };",
        "",
      ].join("\n"),
    );

    const expectedWidth = `./many.mjs:${longType}`.length;
    let lineCount = 0;
    let firstLine = "";
    let lastLine = "";
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      if (lineCount === 0) firstLine = text;
      lastLine = text;
      lineCount += 1;
      return true;
    });

    try {
      const exitCode = await runRules({ format: "human", configFile });
      expect(exitCode).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }

    expect(lineCount).toBe(builtinRules.length + count);
    const firstBuiltin = builtinRules[0];
    expect(firstBuiltin).toBeDefined();
    expect(firstLine.startsWith(`${firstBuiltin!.type.padEnd(expectedWidth)} `)).toBe(true);
    expect(lastLine).toBe(`./many.mjs:${longType} warn   Generated rule\n`);
  });
});
