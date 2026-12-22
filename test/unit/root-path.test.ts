import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatHuman } from "../../src/cli/formats/human.js";
import type { RunResult } from "../../src/engine/aggregate.js";
import { joinRootPath, normalizeRootPath, shouldEmitRoot } from "../../src/engine/root-path.js";

describe("normalizeRootPath", () => {
  it.each([
    ["", "."],
    [".", "."],
    ["./", "."],
    ["./.", "."],
    ["a/..", "."],
    ["a", "a"],
    ["./a/", "a"],
    ["././a/b/", "a/b"],
    ["a//b/./c/", "a/b/c"],
    ["unused/../b", "b"],
    ["../b/", "../b"],
    ["..", ".."],
    ["../", ".."],
    ["/", "/"],
    ["///", "/"],
    ["/.", "/"],
    ["/abs/path/", "/abs/path"],
    ["/abs//path/./sub/../leaf/", "/abs/path/leaf"],
    ["C:/", "C:"],
    [String.raw`./docs\archive/`, String.raw`docs\archive`],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeRootPath(input, path.posix)).toBe(expected);
  });

  it.each([
    ["C:/", "C:/"],
    ["C:/repo/sub/", "C:/repo/sub"],
    [String.raw`C:\folder\..\..`, "C:/"],
    [String.raw`C:folder\..`, "C:."],
    [String.raw`\\server\share\docs\..\..`, "//server/share"],
    [String.raw`\\server\share\docs`, "//server/share/docs"],
    [String.raw`\server\share\docs`, "/server/share/docs"],
  ])("normalizes Windows path %j to %j", (input, expected) => {
    expect(normalizeRootPath(input, path.win32)).toBe(expected);
  });
});

describe("joinRootPath", () => {
  it.each([
    [undefined, "a.md", "a.md"],
    [undefined, ".", "."],
    [".", "a.md", "a.md"],
    [".", ".", "."],
    ["a", "Bad_X.md", "a/Bad_X.md"],
    ["a", ".", "a"],
    ["a", "../preset/markdownlint.yaml", "preset/markdownlint.yaml"],
    ["../shared", "a.md", "../shared/a.md"],
    ["../shared", ".", "../shared"],
    ["/abs/a", "Bad.md", "/abs/a/Bad.md"],
    ["/abs/a", ".", "/abs/a"],
    [String.raw`docs\archive`, String.raw`file\name.md`, String.raw`docs\archive/file\name.md`],
  ])("joins (%j, %j) to %j", (root, file, expected) => {
    expect(joinRootPath(root, file, path.posix)).toBe(expected);
  });

  it.each([
    ["C:/", "../Bad.md", "C:/Bad.md"],
    ["C:/", ".", "C:/"],
    ["C:.", "Bad.md", "C:Bad.md"],
    ["//server/share", "../Bad.md", "//server/share/Bad.md"],
    ["//server/share", ".", "//server/share"],
    ["C:/repo", String.raw`D:\preset\markdownlint.yaml`, "D:/preset/markdownlint.yaml"],
  ])("joins Windows paths (%j, %j) to %j", (root, file, expected) => {
    expect(joinRootPath(root, file, path.win32)).toBe(expected);
  });
});

describe("shouldEmitRoot", () => {
  it("omits root only when empty or solely '.'", () => {
    expect(shouldEmitRoot([])).toBe(false);
    expect(shouldEmitRoot(["."])).toBe(false);
    expect(shouldEmitRoot([".", "."])).toBe(false);
    expect(shouldEmitRoot(["docs"])).toBe(true);
    expect(shouldEmitRoot([".", "docs"])).toBe(true);
    expect(shouldEmitRoot(["a", "b"])).toBe(true);
  });
});

describe("formatHuman with roots", () => {
  it("prints joined finding paths and names the root on root-tied notes and quiet rollups", () => {
    const result: RunResult = {
      schemaVersion: 1,
      findings: [
        {
          ruleId: "local/names",
          ruleType: "file-name",
          root: "a",
          severity: "error",
          kind: "absence",
          message: "no targets matched",
          locator: { file: "." },
          remediation: "fix scope",
        },
        {
          ruleId: "local/names",
          ruleType: "file-name",
          root: "a",
          severity: "error",
          kind: "mismatch",
          message: "bad name",
          locator: { file: "Bad_X.md", line: 3 },
          remediation: "rename",
        },
        {
          ruleId: "local/names",
          ruleType: "file-name",
          root: ".",
          severity: "warn",
          kind: "mismatch",
          message: "warn in dot root",
          locator: { file: "root.md" },
          remediation: "rename",
        },
      ],
      notes: [
        { message: "run-level config note" },
        { message: "exempted: missing companion (debt)", ruleId: "local/pair", root: "a" },
        { message: "note in dot root", ruleId: "local/pair", root: "." },
      ],
      instances: [
        {
          ruleId: "local/empty",
          ruleType: "file-name",
          root: "b",
          outcome: "na",
          findingCount: 0,
          targetsMatched: 0,
          reason: "no targets matched",
        },
        {
          ruleId: "local/ext",
          ruleType: "custom",
          root: "b",
          outcome: "skipped",
          findingCount: 0,
          targetsMatched: 1,
          reason: "capability unavailable: net",
        },
        {
          ruleId: "local/bare-na",
          ruleType: "file-name",
          root: ".",
          outcome: "na",
          findingCount: 0,
          targetsMatched: 0,
        },
      ],
      summary: {
        errors: 2,
        warns: 1,
        notes: 3,
        noteFindings: 0,
        exemptionErrors: 0,
        instances: 3,
        pass: 0,
        na: 2,
        skipped: 1,
      },
      failed: true,
    };

    const output = formatHuman(result);
    expect(output).toContain("a: [error] local/names — no targets matched");
    expect(output).toContain("a/Bad_X.md:3: [error] local/names — bad name");
    expect(output).toContain("root.md: [warn] local/names — warn in dot root");
    expect(output).toContain("NOTE: run-level config note");
    expect(output).toContain("NOTE: [a] exempted: missing companion (debt)");
    expect(output).toContain("NOTE: [.] note in dot root");
    expect(output).toContain("n/a: local/empty [b] (no targets matched)");
    expect(output).toContain("skipped: local/ext [b] (capability unavailable: net)");
    expect(output).toContain("n/a: local/bare-na [.]");
  });
});
