import { fileURLToPath } from "node:url";
import { lint } from "markdownlint/promise";
import { expect, it, vi } from "vitest";
import { runMarkdownlint } from "../../src/adapters/markdownlint/index.js";

vi.mock("markdownlint/promise", () => ({ lint: vi.fn(async () => ({})) }));

const root = { absPath: "/repo", kind: "repo" };
// The adapter reads the file before it calls the mocked lint, so the path has to exist.
const target = {
  root, absPath: fileURLToPath(import.meta.url), relPath: "a.md", nodeType: "file",
} as const;

it("sends a winning off last even when the upstream config already has that key", async () => {
  const value = { MD013: true, "line-length": { line_length: 20 }, MD041: false };
  await runMarkdownlint({
    config: { value, definedIn: "/repo/.xlinter.yaml" },
    rules: { MD013: "off", "first-line-h1": "error" },
    severity: "error",
    onUnavailable: "error",
  }, root, [target]);

  // Checking findings alone cannot distinguish upstream disabling from post-filtering.
  const config = vi.mocked(lint).mock.calls[0]?.[0]?.config;
  expect(Object.entries(config ?? {})).toEqual([
    ["line-length", { line_length: 20 }], ["MD041", false], ["MD013", false],
  ]);
  expect(value.MD013).toBe(true);
});

it("reports a crash that also ends the run with upstream's failure handling", async () => {
  vi.mocked(lint).mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(new Error("second"));
  const result = await runMarkdownlint(
    { rules: {}, severity: "warn", onUnavailable: "skipped" }, root, [target],
  );
  expect(result.findings).toMatchObject([{
    ruleId: "markdownlint", severity: "error", kind: "unobservable",
    message: "rule implementation crashed: first", locator: { file: "a.md" },
  }]);
  expect(result.skippedReason).toBeUndefined();
});
