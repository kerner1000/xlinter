import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { textRule } from "../../src/rules/text/rule.js";
import { DocParseError, type DocFormat, type RuleDescriptor } from "../../src/rule/types.js";
import type { DocNode } from "../../src/structured/doc.js";
import { parseStructured } from "../../src/structured/parse.js";
import { runRuleOnDir } from "../../src/testing/harness.js";

/** Built here, because an editor can drop the mark from a fixture file unnoticed. */
const BOM = "\uFEFF";

/** Every node with its value, position and order, or the parse error. */
function outcome(content: string, format: DocFormat): unknown {
  const nodes: unknown[] = [];
  const add = (node: DocNode): void => {
    nodes.push([node.value, node.locator, node.order]);
    node.select("$[*]").forEach(add);
  };
  try {
    parseStructured("a.yaml", content, format).roots.forEach(add);
  } catch (e) {
    if (!(e instanceof DocParseError)) throw e;
    return { name: e.name, message: e.message, line: e.line };
  }
  return nodes;
}

describe.each<DocFormat>(["yaml", "yaml-multi"])("a byte order mark at the start of a %s file", (format) => {
  it.each([
    ["block sequence", "- a\n- b\n"],
    ["CRLF block sequence", "- a\r\n- b\r\n"],
    ["sequence of mappings", "- name: app\n  port: 80\n- name: web\n"],
    ["nested sequence", "- - a\n  - b\n- c\n"],
    ["indented sequence", "  - a\n  - b\n"],
    ["sequence with aliases", "- &x 1\n- *x\n"],
    ["sequence after a comment", "# c\n- a\n- b\n"],
    ["sequence after a directive", "%YAML 1.2\n---\n- a\n- b\n"],
    ["indented mapping", "  a: 1\n  b: 2\n"],
    ["mapping", "a: 1\nb: [2, 3]\n"],
    ["mapping after a comment", "# c\n\na: 1\n"],
    ["flow collection", "{a: [&x 1, *x]}\n"],
    ["literal block", "|\n  text\n"],
    ["empty file", ""],
  ])("does not change the result: %s", (_name, text) => {
    const plain = outcome(text, format);
    expect(plain).toBeInstanceOf(Array);
    expect(outcome(BOM + text, format)).toEqual(plain);
  });

  it.each([
    ["nested mapping on line 1", "name: app: x\n", "line 1, column 7"],
    ["reserved character on line 1", "@a\n", "line 1, column 1"],
    ["tab on line 1", "\ta: 1\n", "line 1, column 1"],
    ["mapping after a sequence", "- a\nb: 1\n", "line 2, column 1"],
    ["duplicate key on line 2", "a: 1\na: 2\n", "line 2, column 1"],
  ])("does not count in a parse error: %s", (_name, text, position) => {
    const plain = outcome(text, format);
    expect(plain).toMatchObject({ message: expect.stringMatching(new RegExp(`${position}$`)) });
    expect(outcome(BOM + text, format)).toEqual(plain);
  });

  it("keeps the result of a file that parses with the mark", () => {
    // The parser ignores the indentation of a first line after the mark. Without
    // the mark, the first file is malformed and the second has two keys.
    const values = (text: string) =>
      parseStructured("a.yaml", BOM + text, format).roots.map((root) => root.value);
    expect(values("  a: 1\nb: 2\n")).toEqual([{ a: 1, b: 2 }]);
    expect(values("  a:\n  b: 1\n")).toEqual([{ a: { b: 1 } }]);
  });

  it("is data when it is not the first character", () => {
    const parse = (text: string) => parseStructured("a.yaml", text, format);
    expect(parse(`${BOM}${BOM}a: 1\n`).roots[0]!.value).toEqual({ [`${BOM}a`]: 1 });
    expect(() => parse(`${BOM}${BOM}---\na: 1\n`)).toThrow(DocParseError);
    expect(() => parse(`# c\n${BOM}- a\n- b\n`)).toThrow(DocParseError);
  });
});

describe("a byte order mark in a later document or an embedded string", () => {
  it("still breaks a block sequence in a later document", () => {
    expect(outcome(`- a\n...\n${BOM}- b\n- c\n`, "yaml-multi")).toMatchObject({ line: 3 });
  });

  it("parses each document after a marked sequence", () => {
    const text = "- a\n---\n- b\n---\nc: 1\n";
    const plain = outcome(text, "yaml-multi");
    expect(plain).toBeInstanceOf(Array);
    expect(outcome(BOM + text, "yaml-multi")).toEqual(plain);
  });

  it("reports the second document of a marked sequence under parse: yaml", () => {
    expect(outcome(`${BOM}- a\n---\n- b\n`, "yaml")).toMatchObject({
      name: "MultipleDocumentsError",
      line: 2,
    });
  });

  it.each([
    ["literal block", `cfg: |\n  ${BOM}- a\n  - b\n`],
    ["quoted string", `cfg: "${BOM}- a\\n- b\\n"\n`],
  ])("still breaks a block sequence in a decoded string: %s", (_name, text) => {
    const carrier = parseStructured("a.yaml", text, "yaml").select("$.cfg")[0]!;
    expect(carrier.decode("yaml")).toEqual({
      ok: false,
      reason: "parse-error",
      message: "Unexpected scalar at node end at line 1, column 4 of the embedded string",
    });
  });

  it("maps a decoded string to its lines in a marked sequence", () => {
    const text = "- cfg: |\n    a: 1\n- cfg: 'b: 2'\n";
    const positions = (content: string) =>
      parseStructured("a.yaml", content, "yaml").select("$[*].cfg").map((carrier) => {
        const decoded = carrier.decode("yaml");
        return decoded.ok ? decoded.doc.select("$[*]").map((n) => n.locator) : decoded;
      });
    expect(positions(text)).toMatchObject([[{ line: 2, column: 8 }], [{ line: 3, column: 8 }]]);
    expect(positions(BOM + text)).toEqual(positions(text));
  });
});

describe("rules on a file that starts with a byte order mark", () => {
  async function run(rule: unknown, file: string, content: string, options: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "xlinter-bom-yaml-"));
    try {
      writeFileSync(join(dir, file), content);
      const descriptor = rule as RuleDescriptor<unknown>;
      const result = await runRuleOnDir(descriptor, dir, descriptor.meta.optionsSchema.parse(options));
      return result.findings.map((f) => [f.kind, f.locator.line, f.locator.column]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("checks a block sequence under parse: yaml", async () => {
    const options = {
      parse: "yaml",
      select: "$[*]",
      assert: [{ path: "$.name", eq: "app" }],
    };
    expect(await run(nodesRule, "a.yaml", `${BOM}- name: app\n- name: app\n`, options)).toEqual([]);
    expect(await run(nodesRule, "a.yaml", `${BOM}- name: web\n- name: app\n`, options)).toEqual([
      ["mismatch", 1, 9],
    ]);
  });

  it("rejects the mark under parse: json", async () => {
    const options = { parse: "json", select: "$", assert: [{ path: "$.name", required: true }] };
    expect(await run(nodesRule, "a.json", '{"name": "app"}\n', options)).toEqual([]);
    expect(await run(nodesRule, "a.json", `${BOM}{"name": "app"}\n`, options)).toEqual([
      ["parse-error", undefined, undefined],
    ]);
  });

  it("matches text patterns against line 1 with the mark attached", async () => {
    const content = `${BOM}TODO remove\n`;
    expect(await run(textRule, "a.txt", content, { forbidMatch: ["^TODO"] })).toEqual([]);
    expect(await run(textRule, "a.txt", content, { requireMatch: ["^TODO"] })).toHaveLength(1);
    expect(await run(textRule, "a.txt", content, { forbidMatch: ["^\\uFEFF?TODO"] })).toHaveLength(1);
    expect(await run(textRule, "a.txt", content, { forbid: ["TODO"] })).toHaveLength(1);
  });
});
