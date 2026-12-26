import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { builtinRules } from "../../src/index.js";
import { parseStructured } from "../../src/structured/parse.js";

/*
 * The Options table of a rule page is written by hand, so compare it with the rule's own
 * options schema. Only the first table under `## Options` is read. It has one row per
 * option, or dotted rows such as `scope.include` for the fields of an object option.
 * The Type and Default columns are not compared.
 */
type JsonSchema = z.core.JSONSchema.BaseSchema;

const HEADER = ["Option", "Type", "Default", "Description"];

/** The cells of the first table under `## Options`, header and delimiter rows included. */
function optionsTable(page: string): string[][] {
  const section = page.split(/^## Options$/m)[1]?.split(/^## /m)[0] ?? "";
  const lines = section.split("\n");
  const start = lines.findIndex((line) => line.startsWith("|"));
  if (start === -1) return [];
  const length = lines.slice(start).findIndex((line) => !line.startsWith("|"));
  return lines
    .slice(start, length === -1 ? undefined : start + length)
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

/** Documented options: the name without backticks, and whether the row says "Required". */
function documentedOptions(page: string): { name: string; required: boolean }[] {
  const [header, , ...rows] = optionsTable(page);
  expect(header, "header of the first Options table").toEqual(HEADER);
  return rows.map((cells) => {
    expect(cells, `cells of the row ${cells.join(" | ")}`).toHaveLength(HEADER.length);
    return {
      name: cells[0]!.replaceAll("`", ""),
      required: /^Required\b/.test(cells[3]!),
    };
  });
}

/** Whether a config must write the dotted path: every key on the way has to be required. */
function isRequired(schema: JsonSchema, dotted: string): boolean | undefined {
  let node: JsonSchema | boolean = schema;
  let required = true;
  for (const key of dotted.split(".")) {
    if (typeof node === "boolean") return undefined;
    const child: JsonSchema | boolean | undefined = node.properties?.[key];
    if (child === undefined) return undefined;
    required &&= node.required?.includes(key) ?? false;
    node = child;
  }
  return required;
}

describe.each(builtinRules.map((rule) => ({ type: rule.type, meta: rule.meta })))(
  "$type rule page",
  ({ meta }) => {
    const page = readFileSync(meta.docsFile, "utf8");
    // Converted as for the published schema: an option with a default is not required, and a
    // type JSON Schema cannot express becomes "any" instead of an error.
    const schema = z.toJSONSchema(meta.optionsSchema, { io: "input", unrepresentable: "any" });

    it("has a row for every option and for no other", () => {
      const documented = new Set(documentedOptions(page).map(({ name }) => name.split(".")[0]));
      expect([...documented].sort()).toEqual(Object.keys(schema.properties ?? {}).sort());
    });

    it("marks exactly the required options as required", () => {
      const rows = documentedOptions(page);
      const onPage = Object.fromEntries(rows.map(({ name, required }) => [name, required]));
      const inSchema = Object.fromEntries(rows.map(({ name }) => [name, isRequired(schema, name)]));
      expect(onPage).toEqual(inSchema);
    });

    it("declares the rule's default severity in its frontmatter", () => {
      const frontmatter = parseStructured(meta.docsFile, page, "frontmatter");
      expect(frontmatter.select("$.defaultSeverity").map((node) => node.value)).toEqual([
        meta.defaultSeverity,
      ]);
    });
  },
);
