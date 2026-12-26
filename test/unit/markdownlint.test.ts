import { lint } from "markdownlint/promise";
import { expect, it, vi } from "vitest";
import { runMarkdownlint } from "../../src/adapters/markdownlint/index.js";

vi.mock("markdownlint/promise", () => ({ lint: vi.fn(async () => ({})) }));

it("sends a winning off last even when the upstream config already has that key", async () => {
  const root = { absPath: "/repo", kind: "repo" };
  const value = { MD013: true, "line-length": { line_length: 20 }, MD041: false };
  await runMarkdownlint({
    config: { value, definedIn: "/repo/.xlinter.yaml" },
    rules: { MD013: "off", "first-line-h1": "error" },
    severity: "error",
    onUnavailable: "error",
  }, root, [{ root, absPath: "/repo/a.md", relPath: "a.md", nodeType: "file" }]);

  // Checking findings alone cannot distinguish upstream disabling from post-filtering.
  const config = vi.mocked(lint).mock.calls[0]?.[0]?.config;
  expect(Object.entries(config ?? {})).toEqual([
    ["line-length", { line_length: 20 }], ["MD041", false], ["MD013", false],
  ]);
  expect(value.MD013).toBe(true);
});
