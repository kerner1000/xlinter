import { fileURLToPath } from "node:url";
import { lint } from "markdownlint/promise";
import { describe, expect, it, vi } from "vitest";
import { runMarkdownlint } from "../../src/adapters/markdownlint/index.js";
import { makeDoc } from "../../src/structured/doc.js";

vi.mock("markdownlint/promise", () => ({ lint: vi.fn(async () => ({})) }));

const LARGE_COUNT = 200_000;

const noPosition = () => undefined;
const noOrder = () => undefined;

describe("wildcard selector on large collections", () => {
  it("selects all elements of a large array with $[*] without overflowing the call stack", () => {
    const items = Array.from({ length: LARGE_COUNT }, (_, i) => i);
    const doc = makeDoc("large.json", [
      { value: items, positionOf: noPosition, orderOf: noOrder },
    ]);

    const selected = doc.select("$[*]");

    expect(selected).toHaveLength(LARGE_COUNT);
    expect(selected[0]?.value).toBe(0);
    expect(selected[0]?.locator.docPath).toBe("$[0]");
    expect(selected[LARGE_COUNT - 1]?.value).toBe(LARGE_COUNT - 1);
    expect(selected[LARGE_COUNT - 1]?.locator.docPath).toBe(`$[${LARGE_COUNT - 1}]`);
  });

  it("selects all entries of a large mapping with $.* without overflowing the call stack", () => {
    const mapping: Record<string, number> = {};
    for (let i = 0; i < LARGE_COUNT; i++) {
      mapping[`k${i}`] = i;
    }
    const doc = makeDoc("large.yaml", [
      { value: mapping, positionOf: noPosition, orderOf: noOrder },
    ]);

    const selected = doc.select("$.*");

    expect(selected).toHaveLength(LARGE_COUNT);
    expect(selected[0]?.value).toBe(0);
    expect(selected[0]?.locator.docPath).toBe("$.k0");
    expect(selected[LARGE_COUNT - 1]?.value).toBe(LARGE_COUNT - 1);
    expect(selected[LARGE_COUNT - 1]?.locator.docPath).toBe(`$.k${LARGE_COUNT - 1}`);
  });
});

describe("markdownlint adapter with large failure lists", () => {
  it("collects large crash-failure lists in runMarkdownlint without overflowing the call stack", async () => {
    const root = { absPath: "/repo", kind: "repo" };
    const target = {
      root,
      absPath: fileURLToPath(import.meta.url),
      relPath: "huge.md",
      nodeType: "file",
    } as const;
    const crashErrors = Array.from({ length: LARGE_COUNT }, (_, i) => ({
      lineNumber: 1,
      ruleNames: ["MD999", "custom-rule"],
      ruleDescription: "Custom rule",
      ruleInformation: null,
      errorDetail: `This rule threw an exception: boom ${i}`,
      errorContext: null,
      errorRange: null,
      fixInfo: null,
      severity: "error" as const,
    }));

    vi.mocked(lint)
      .mockRejectedValueOnce(new Error("boom 0"))
      .mockResolvedValueOnce({ "huge.md": crashErrors });

    const result = await runMarkdownlint(
      { rules: {}, severity: "warn", onUnavailable: "error" },
      root,
      [target],
    );

    expect(result.findings).toHaveLength(LARGE_COUNT);
    expect(result.findings[0]).toMatchObject({
      ruleId: "markdownlint/MD999",
      severity: "error",
      kind: "unobservable",
      message: "rule implementation crashed: boom 0",
      locator: { file: "huge.md" },
      sourceRuleId: "MD999",
      sourceRuleAliases: ["custom-rule"],
    });
    expect(result.findings[LARGE_COUNT - 1]?.message).toBe(
      `rule implementation crashed: boom ${LARGE_COUNT - 1}`,
    );
    expect(result.notes).toHaveLength(1);
  });
});
