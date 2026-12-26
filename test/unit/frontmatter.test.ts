import { describe, expect, it } from "vitest";
import { DocParseError } from "../../src/rule/types.js";
import { parseStructured } from "../../src/structured/parse.js";

describe("parseStructured frontmatter delimiter handling", () => {
  it("does not close frontmatter on indented --- or ... inside a block scalar", () => {
    const content = [
      "---",
      "title: Guide",
      "body: |",
      "  # Embedded heading",
      "  ---",
      "  between markers",
      "  ...",
      "  \t---",
      "  tail",
      "after: kept",
      "---",
      "# Body",
      "",
    ].join("\n");

    const doc = parseStructured("guide.md", content, "frontmatter");

    expect(doc.select("$.title")[0]).toMatchObject({
      value: "Guide",
      locator: { file: "guide.md", line: 2, column: 8, docPath: "$.title" },
    });
    expect(doc.select("$.body")[0]).toMatchObject({
      value: "# Embedded heading\n---\nbetween markers\n...\n\t---\ntail\n",
      locator: { file: "guide.md", line: 3, column: 7, docPath: "$.body" },
    });
    expect(doc.select("$.after")[0]).toMatchObject({
      value: "kept",
      locator: { file: "guide.md", line: 10, column: 8, docPath: "$.after" },
    });
  });

  it("preserves exact line offsets for embedded decode and parse errors after indented markers", () => {
    const withEmbedded = [
      "---",
      "example: |",
      "  ---",
      "  ...",
      "config: |",
      "  mode: strict",
      "---",
      "# Body",
      "",
    ].join("\n");

    const doc = parseStructured("embedded.md", withEmbedded, "frontmatter");
    const decoded = doc.select("$.config")[0]!.decode("yaml");
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.degraded).toBe(false);
    expect(decoded.doc.select("$.mode")[0]).toMatchObject({
      value: "strict",
      locator: {
        file: "embedded.md",
        line: 6,
        column: 9,
        embeddedIn: "$.config",
        docPath: "$.mode",
      },
    });

    const withSyntaxError = [
      "---",
      "example: |",
      "  ---",
      "broken: [unclosed",
      "---",
      "",
    ].join("\n");

    expect(() => parseStructured("broken.md", withSyntaxError, "frontmatter")).toThrow(
      DocParseError,
    );
    try {
      parseStructured("broken.md", withSyntaxError, "frontmatter");
    } catch (err) {
      expect(err).toBeInstanceOf(DocParseError);
      expect((err as DocParseError).line).toBe(4);
    }
  });

  it.each([
    { name: "two spaces before opening ---", content: "  ---\nnot yaml: [\n---\n" },
    { name: "one space before opening ---", content: " ---\ntitle: Draft\n---\n" },
    { name: "tab before opening ---", content: "\t---\ntitle: Draft\n---\n" },
    { name: "space after UTF-8 BOM", content: "\uFEFF ---\ntitle: Draft\n---\n" },
    { name: "double UTF-8 BOM", content: "\uFEFF\uFEFF---\ntitle: Draft\n---\n" },
    { name: "trailing non-whitespace on opening ---", content: "--- extra\ntitle: Draft\n---\n" },
    { name: "four dashes on opening line", content: "----\ntitle: Draft\n---\n" },
    { name: "vertical whitespace on opening ---", content: "---\v\ntitle: Draft\n---\n" },
    { name: "form feed on opening ---", content: "---\f\ntitle: Draft\n---\n" },
    { name: "unclosed frontmatter", content: "---\ntitle: Draft\n# Body\n" },
    { name: "indented closing delimiter only", content: "---\ntitle: Draft\n  ---\n" },
    { name: "BOM on closing delimiter only", content: "---\ntitle: Draft\n\uFEFF---\n" },
    { name: "trailing non-whitespace on closing ...", content: "---\ntitle: Draft\n... extra\n" },
    { name: "vertical whitespace on closing ---", content: "---\ntitle: Draft\n---\v\n" },
  ])("rejects $name as no frontmatter", ({ content }) => {
    try {
      parseStructured("doc.md", content, "frontmatter");
      expect.unreachable("expected DocParseError");
    } catch (err) {
      expect(err).toBeInstanceOf(DocParseError);
      expect(err).toMatchObject({
        message: "no frontmatter block found",
        file: "doc.md",
        line: 1,
      });
    }
  });

  it("handles UTF-8 BOM, CRLF line endings, trailing spaces/tabs, and ... closing delimiter", () => {
    const content = [
      "\uFEFF---  \t ",
      "title: Release",
      "notes: |",
      "  ---",
      "  ...",
      "owner: ops",
      "... \t",
      "# Release",
      "",
    ].join("\r\n");

    const doc = parseStructured("release.md", content, "frontmatter");

    expect(doc.select("$.title")[0]).toMatchObject({
      value: "Release",
      locator: { file: "release.md", line: 2, column: 8, docPath: "$.title" },
    });
    expect(doc.select("$.notes")[0]).toMatchObject({
      value: "---\n...\n",
      locator: { file: "release.md", line: 3, column: 8, docPath: "$.notes" },
    });
    expect(doc.select("$.owner")[0]).toMatchObject({
      value: "ops",
      locator: { file: "release.md", line: 6, column: 8, docPath: "$.owner" },
    });
  });

  it("supports LF frontmatter closed by ... and empty frontmatter with BOM", () => {
    const withDots = "---\ntitle: Notes\n...\n# Body\n";
    const doc = parseStructured("notes.md", withDots, "frontmatter");
    expect(doc.select("$.title")[0]).toMatchObject({
      value: "Notes",
      locator: { file: "notes.md", line: 2, column: 8, docPath: "$.title" },
    });

    const empty = "\uFEFF---\r\n---\r\n# Body\r\n";
    const emptyDoc = parseStructured("empty.md", empty, "frontmatter");
    expect(emptyDoc.roots[0]?.value).toBeNull();
  });
});
