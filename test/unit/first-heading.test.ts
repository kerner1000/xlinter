import { describe, expect, it } from "vitest";
import { firstHeadingRule } from "../../src/rules/first-heading/rule.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";

/**
 * Edge cases the fixture harness cannot assert cleanly: non-LF line endings
 * (Git normalizes CRLF in checked-in fixtures), leading UTF-8 BOMs, tab-indented
 * fence lines, and exact expected/found payload fields.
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

describe("first-heading stems containing replacement patterns", () => {
  it.each(["a$&b", "cost$'s", "x$`y", "p$$q", "d$1e"])(
    "accepts an H1 equal to the stem %s",
    async (stem) => {
      const inv = await runFirstHeading(`${stem}.md`, `# ${stem}\n`);
      expect(inv.findings).toEqual([]);
    },
  );

  it("reports the escaped stem as the expected pattern", async () => {
    const inv = await runFirstHeading("a$&b.md", "# Wrong Title\n");
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "mismatch",
      expected: "^a\\$&b$",
      found: "Wrong Title",
    });
  });

  it("rejects an H1 that spells out the placeholder instead of the stem", async () => {
    const inv = await runFirstHeading("a$&b.md", "# a${stem}b\n");
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({ kind: "mismatch", expected: "^a\\$&b$" });
  });

  it("does not copy the rest of the pattern into the stem", async () => {
    const inv = await runFirstHeading("x$'.md", "# x$'a\n", "^${stem}(a)$");
    expect(inv.findings).toEqual([]);
  });
});

describe("first-heading closing sequences", () => {
  it.each([
    { heading: "# Title #", text: "Title" },
    { heading: "# Title ##  ", text: "Title" },
    { heading: "#   Title\t#\t", text: "Title" },
    { heading: "# Title ### ", text: "Title" },
    { heading: "# #", text: "" },
    { heading: "# ## ", text: "" },
    { heading: "# foo#", text: "foo#" },
    { heading: "# C#", text: "C#" },
    { heading: "# foo \\#", text: "foo \\#" },
    { heading: "# foo #\\##", text: "foo #\\##" },
    { heading: "# foo ### b", text: "foo ### b" },
    { heading: "# foo # bar #", text: "foo # bar" },
  ])("reads $heading as $text", async ({ heading, text }) => {
    const inv = await runFirstHeading("guide.md", `${heading}\n`, "^(?!)");
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "mismatch",
      message: `first heading "${text}" does not match the required pattern`,
      found: text,
    });
  });

  it("accepts a closed heading equal to the stem", async () => {
    const inv = await runFirstHeading("guide.md", "# guide #\r\n");
    expect(inv.findings).toEqual([]);
  });
});

describe("first-heading frontmatter boundary and BOM edge cases", () => {
  it("treats an unclosed leading thematic break as body content", async () => {
    const content = ["---", "", "# guide", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it("reports the real H1 line after an unclosed leading thematic break", async () => {
    const content = ["---", "", "# Wrong Title", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "mismatch",
      locator: { file: "guide.md", line: 3 },
      expected: "^guide$",
      found: "Wrong Title",
    });
  });

  it("stops on a lower heading after an unclosed leading thematic break", async () => {
    const content = ["---", "", "## Subheading", "# guide", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toHaveLength(1);
    expect(inv.findings[0]).toMatchObject({
      kind: "absence",
      locator: { file: "guide.md", line: 1 },
      found: "no H1",
    });
  });

  it("strips a leading UTF-8 BOM before checking line 1 headings", async () => {
    const valid = await runFirstHeading("guide.md", "\uFEFF# guide\n");
    expect(valid.findings).toEqual([]);

    const mismatch = await runFirstHeading("guide.md", "\uFEFF# Wrong\n");
    expect(mismatch.findings).toHaveLength(1);
    expect(mismatch.findings[0]).toMatchObject({
      kind: "mismatch",
      locator: { file: "guide.md", line: 1 },
      expected: "^guide$",
      found: "Wrong",
    });

    const lower = await runFirstHeading("guide.md", "\uFEFF## Wrong\n# guide\n");
    expect(lower.findings).toHaveLength(1);
    expect(lower.findings[0]).toMatchObject({
      kind: "absence",
      locator: { file: "guide.md", line: 1 },
      found: "no H1",
    });
  });

  it("strips a leading UTF-8 BOM before frontmatter", async () => {
    const lf = await runFirstHeading(
      "guide.md",
      ["\uFEFF---", "title: x", "# yaml comment", "---", "# guide", ""].join("\n"),
    );
    expect(lf.findings).toEqual([]);

    const crlf = await runFirstHeading(
      "guide.md",
      ["\uFEFF---", "title: x", "# yaml comment", "...", "# guide", ""].join("\r\n"),
    );
    expect(crlf.findings).toEqual([]);
  });

  it("does not treat an indented --- on line 1 as frontmatter", async () => {
    const content = ["  ---", "# guide", "---", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });

  it("does not close frontmatter on indented --- or ... inside a YAML block scalar", async () => {
    const withDashes = [
      "---",
      "title: x",
      "body: |",
      "  ---",
      "# yaml comment after indented dashes",
      "---",
      "# guide",
      "",
    ].join("\n");
    expect((await runFirstHeading("guide.md", withDashes)).findings).toEqual([]);

    const withDots = [
      "---",
      "title: x",
      "body: |",
      "  ...",
      "# yaml comment after indented dots",
      "...",
      "# guide",
      "",
    ].join("\n");
    expect((await runFirstHeading("guide.md", withDots)).findings).toEqual([]);
  });

  it("allows trailing spaces and tabs on column-zero frontmatter delimiters", async () => {
    const content = ["---  \t", "title: x", "# yaml comment", "... \t", "# guide", ""].join("\n");
    const inv = await runFirstHeading("guide.md", content);
    expect(inv.findings).toEqual([]);
  });
});
