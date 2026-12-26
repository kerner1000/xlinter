import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { forbiddenTokensRule } from "../../src/rules/forbidden-tokens/rule.js";
import { DocParseError, type RuleDescriptor } from "../../src/rule/types.js";
import type { StructuredDoc } from "../../src/structured/doc.js";
import { parseStructured } from "../../src/structured/parse.js";
import { runRuleOnDir } from "../../src/testing/harness.js";

/**
 * A UTF-8 byte order mark at the start of a file is not text: an editor shows
 * the first character after it in column 1. Only line 1 of the file is
 * affected, and only when the mark is the file's first character.
 */
const BOM = "\uFEFF";

function at(doc: StructuredDoc, selector: string): [number | undefined, number | undefined][] {
  return doc.select(selector).map((node) => [node.locator.line, node.locator.column]);
}

describe("structured positions in a file that starts with a byte order mark", () => {
  it("reports line-1 columns as they are without the mark", () => {
    const text = "a: 2\nb: [3, 4]\n";
    const plain = parseStructured("a.yaml", text, "yaml");
    const marked = parseStructured("a.yaml", BOM + text, "yaml");

    expect(at(marked, "$")).toEqual([[1, 1]]);
    expect(at(marked, "$.a")).toEqual([[1, 4]]);
    for (const selector of ["$", "$.a", "$.b", "$.b[1]"]) {
      expect(at(marked, selector), selector).toEqual(at(plain, selector));
    }
  });

  it("corrects flow content and aliases on line 1", () => {
    const marked = parseStructured("flow.yaml", `${BOM}{a: [&x 1, *x]}\n`, "yaml");
    expect(at(marked, "$.a[*]")).toEqual([[1, 9], [1, 12]]);
  });

  it("corrects only the first line of a multi-document file", () => {
    const marked = parseStructured("multi.yaml", `${BOM}a: 2\n---\na: 3\n`, "yaml-multi");
    expect(at(marked, "$.a")).toEqual([[1, 4], [3, 4]]);
  });

  it("pins a degraded decode to the corrected column of its carrier", () => {
    const marked = parseStructured("carrier.yaml", `${BOM}cfg: "a: 1"\n`, "yaml");
    const carrier = marked.select("$.cfg")[0]!;
    expect(carrier.locator).toMatchObject({ line: 1, column: 6 });
    const decoded = carrier.decode("yaml");
    expect(decoded).toMatchObject({ ok: true, degraded: true });
    if (!decoded.ok) return;
    expect(at(decoded.doc, "$.a")).toEqual([[1, 6]]);
  });

  it("keeps counting a mark that is not the first character of the file", () => {
    // At the start of a later document.
    const later = parseStructured("later.yaml", `a: 2\n...\n${BOM}b: 3\n`, "yaml-multi");
    expect(at(later, "$.b")).toEqual([[3, 5]]);

    // Inside a literal block that is decoded as its own document.
    const outer = parseStructured("outer.yaml", `cfg: |\n  ${BOM}a: 1\n`, "yaml");
    const decoded = outer.select("$.cfg")[0]!.decode("yaml");
    expect(decoded).toMatchObject({ ok: true, degraded: false });
    if (!decoded.ok) return;
    expect(at(decoded.doc, "$.a")).toEqual([[2, 7]]);

    // On the first line of a frontmatter block, which is line 2 of the file.
    const inner = parseStructured("inner.md", `---\n${BOM}title: x\n---\n`, "frontmatter");
    expect(at(inner, "$.title")).toEqual([[2, 9]]);
  });

  it("leaves frontmatter positions as they are", () => {
    const marked = parseStructured("page.md", `${BOM}---\ntitle: x\n---\n# Page\n`, "frontmatter");
    expect(at(marked, "$.title")).toEqual([[2, 8]]);
  });

  it("leaves BOM-prefixed JSON to the parser", () => {
    const parse = () => parseStructured("pkg.json", `${BOM}{"license": "MIT"}\n`, "json");
    expect(parse).toThrow(DocParseError);
    expect(parse).toThrow(/invalid JSON/);
  });
});

describe("forbidden-tokens columns in a file that starts with a byte order mark", () => {
  const rule = forbiddenTokensRule as RuleDescriptor<unknown>;

  async function columns(file: string, content: string, options: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "xlinter-bom-columns-"));
    try {
      writeFileSync(join(dir, file), content);
      const run = await runRuleOnDir(rule, dir, rule.meta.optionsSchema.parse(options));
      return run.findings.map((f) => [f.kind, f.locator.line, f.locator.column]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("does not count the mark on line 1 of a raw-text scan", async () => {
    expect(await columns("notes.txt", `${BOM}bad\nbad x bad\n`, { tokens: ["bad"] })).toEqual([
      ["forbidden", 1, 1],
      ["forbidden", 2, 1],
      ["forbidden", 2, 7],
    ]);
  });

  it("still finds a token that is the mark or starts with it, in column 1", async () => {
    const content = `${BOM}bad\n`;
    expect(await columns("notes.txt", content, { tokens: [BOM], boundary: "none" })).toEqual([
      ["forbidden", 1, 1],
    ]);
    expect(await columns("notes.txt", content, { tokens: [`${BOM}bad`] })).toEqual([
      ["forbidden", 1, 1],
    ]);
  });

  it("does not count the mark on line 1 of a structured scan", async () => {
    const options = { tokens: ["bad"], parse: "yaml", select: "$.a" };
    expect(await columns("notes.yaml", `${BOM}a: bad\n`, options)).toEqual([["forbidden", 1, 4]]);
  });
});
