import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { RunResult } from "../../src/index.js";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliPath = path.join(projectRoot, "dist", "cli", "main.js");
const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cliPath, ...args], { cwd, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
    });
  });
}

function nestedFlowArrays(depth: number): string {
  return `{"a": ${"[".repeat(depth)}1${"]".repeat(depth)}}`;
}

const CONFIG = `version: 1
discovery: walk
ignore: [.xlinter.yaml]
rules:
  j:
    type: nodes
    targets: { include: ["*.json"] }
    parse: json
    select: "$"
    assert:
      - { path: "$.a", required: true }
  y:
    type: nodes
    targets: { include: ["*.yaml"] }
    parse: yaml
    select: "$"
    assert:
      - { path: "$.a", required: true }
`;

describe("deeply nested files in CLI runs", () => {
  it("reports nesting depth deterministically, exits 1, and still checks other files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-deep-nesting-"));
    tempDirs.push(dir);
    await writeFile(path.join(dir, ".xlinter.yaml"), CONFIG);
    await writeFile(path.join(dir, "deep.json"), nestedFlowArrays(5_000));
    await writeFile(path.join(dir, "deep.yaml"), nestedFlowArrays(5_000));
    await writeFile(path.join(dir, "nested100.json"), nestedFlowArrays(100));
    await writeFile(path.join(dir, "nested100.yaml"), nestedFlowArrays(100));
    await writeFile(path.join(dir, "missing-a.json"), '{"b": 1}\n');
    await writeFile(path.join(dir, "broken.json"), '{"a": [1\n');
    await writeFile(path.join(dir, "broken.yaml"), "a: [1\n");

    const run1 = await runCli([], dir);
    const run2 = await runCli([], dir);
    expect(run1.code).toBe(1);
    expect(run2.code).toBe(1);
    expect(run1.stderr).toBe("");
    expect(run1.stdout).toBe(run2.stdout);

    const jsonRun = await runCli(["--format", "json"], dir);
    expect(jsonRun.code).toBe(1);
    const result = JSON.parse(jsonRun.stdout) as RunResult;

    const byFile = new Map(result.findings.map((f) => [f.locator.file, f]));
    expect([...byFile.keys()].sort()).toEqual([
      "broken.json",
      "broken.yaml",
      "deep.json",
      "deep.yaml",
      "missing-a.json",
    ]);

    for (const file of ["deep.json", "deep.yaml"]) {
      const finding = byFile.get(file);
      expect(finding).toMatchObject({
        kind: "parse-error",
        severity: "error",
        message: "cannot parse target: content is nested too deeply to parse",
        locator: { file },
        remediation: "Reduce the nesting in the file, or exclude it from the rule's targets.",
      });
      expect(finding?.locator).not.toHaveProperty("line");
      expect(finding?.locator).not.toHaveProperty("column");
      expect(finding?.message).not.toMatch(/call stack|stack overflow|column/i);
    }

    // Sibling valid file with missing field is still checked.
    expect(byFile.get("missing-a.json")).toMatchObject({
      kind: "absence",
      severity: "error",
    });

    // Controls: syntax errors keep their messages and remediation.
    for (const file of ["broken.json", "broken.yaml"]) {
      expect(byFile.get(file)).toMatchObject({
        kind: "parse-error",
        severity: "error",
        remediation: "Fix the file's syntax; the rule cannot evaluate malformed content.",
      });
      expect(byFile.get(file)?.message).toContain("column");
    }

    // Control: 100 nested levels parse and pass without findings.
    expect(byFile.has("nested100.json")).toBe(false);
    expect(byFile.has("nested100.yaml")).toBe(false);
  });
});
