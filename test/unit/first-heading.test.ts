import { describe, expect, it } from "vitest";
import { firstHeadingRule } from "../../src/rules/first-heading/rule.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";

/**
 * Edge cases the fixture harness cannot assert cleanly: non-LF line endings
 * (Git normalizes CRLF in checked-in fixtures), tab-indented fence lines, and exact
 * expected/found payload fields.
 */

async function runFirstHeading(relPath: string, content: string, pattern = "^${stem}$") {
  const root: TargetRoot = { absPath: "/virtual", kind: "repo" };
  const target: Target = {
    absPath: `/virtual/${relPath}`,
    relPath,
    root,
    nodeType: "file",
  };
  const entry: ResolvedRuleEntry = {
    id: "test/first-heading",
    type: "first-heading",
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: "/virtual/.xlinter.yaml",
    include: ["*.md"],
  };
  const base = realServices();
  const services = {
    ...base,
    fs: { ...base.fs, readText: async () => content },
  };
  return runInstanceForTesting(firstHeadingRule, entry, { pattern }, root, [target], services);
}

describe("first-heading fence and CRLF edge cases", () => {
  it("handles CRLF frontmatter, CRLF backtick/tilde fences, and trailing whitespace on closing fences", async () => {
    const content = [
      "---",
      "title: Draft",
      "...",
      "```bash",
      "# shell comment",
      "## subheading in code",
      "```  \t ",
      "~~~sh",
      "# tilde comment",
      "~~~ ",
      "# guide",
      "",
    ].join("\r\n");

    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it.each([
    { name: "CRLF", lineEnding: "\r\n" },
    { name: "CR", lineEnding: "\r" },
  ])("reports the real H1 line and payload with $name endings", async ({ lineEnding }) => {
    const content = [
      "---",
      "title: Draft",
      "---",
      "```bash",
      "# install dependencies",
      "```",
      "",
      "# Wrong Title  ",
      "",
    ].join(lineEnding);

    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "mismatch",
      locator: { file: "guide.md", line: 8 },
      expected: "^guide$",
      found: "Wrong Title",
    });
  });

  it("does not treat a tab-indented fence line as a fenced code block opener", async () => {
    const content = ["\t```bash", "\t# indented code comment", "# guide", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it("does not close a fence when trailing non-whitespace follows the fence characters", async () => {
    const content = [
      "```bash",
      "``` not-closing",
      "# still inside fence",
      "```",
      "# guide",
      "",
    ].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it("does not close a fence on a 4-space indented fence line", async () => {
    const content = [
      "```bash",
      "    ```",
      "# still inside fence",
      "```",
      "# guide",
      "",
    ].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it("ignores lower headings inside fences without stopping before the real H1", async () => {
    const content = ["```md", "## heading inside fence", "```", "# guide", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it("stops on a lower heading after a closed fence", async () => {
    const content = [
      "```md",
      "## heading inside fence",
      "```",
      "## real subheading before h1",
      "# guide",
      "",
    ].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "absence",
      locator: { file: "guide.md", line: 1 },
      found: "no H1",
    });
  });
});
