import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020, type Schema } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * The published schema states three option rules that span several keys, and only where every
 * entry of a file is a distinct instance. `validate-config` stays the authority, so each case
 * runs both: the schema may accept what the command rejects, never the reverse.
 *
 * - `ok`: both accept.
 * - `cross-field`: both reject, the schema through one of the three rules.
 * - `other`: both reject, the schema through an older keyword and none of the three rules.
 * - `gap`: the schema accepts and the command rejects.
 */
type Verdict = "ok" | "cross-field" | "other" | "gap";
type Case = [name: string, verdict: Verdict, config: string, base?: string];

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const schema = JSON.parse(
  readFileSync(new URL("../../schema/xlinter-config.schema.json", import.meta.url), "utf8"),
) as Schema;

// Strict mode with one check off: the schema uses keywords such as `properties` and `maxItems`
// without a `type` beside them, mostly inside conditions. Unknown keywords and formats still
// throw, and anything strict mode would only log fails the compile test below.
const warnings: string[] = [];
const warn = (...args: unknown[]): void => void warnings.push(args.join(" "));
const ajv = new Ajv2020({
  allErrors: true,
  strictTypes: false,
  strictTuples: true,
  logger: { log: warn, warn, error: warn },
});
const validate = ajv.compile(schema);

const emptyText = "{ type: text }";
const text = "{ type: text, require: [hello] }";
const selectOnly = '{ type: forbidden-tokens, tokens: [acme], select: "$" }';
const table = 'type: node-table, parse: yaml, select: "$.rows[*]", key: "$.id"';
const closed = `{ ${table}, closedWorld: true }`;
const child = "extends: [./base.yaml]\n";

const cases: Case[] = [
  // Invalid examples, each in a file whose entries are distinct instances.
  ["text without options", "cross-field", `rules: { a: ${emptyText} }`],
  [
    "text with only empty lists",
    "cross-field",
    "rules: { a: { type: text, require: [], forbid: [], requireMatch: [], forbidMatch: [] } }",
  ],
  ["select without parse", "cross-field", `rules: { a: ${selectOnly} }`],
  ["closedWorld without rows", "cross-field", `rules: { a: ${closed} }`],
  ["closedWorld with empty rows", "cross-field", `rules: { a: { ${table}, closedWorld: true, rows: {} } }`],
  ["an invalid entry among qualified names", "cross-field", `rules: { local/a: ${emptyText}, local/b: ${text} }`],
  ["an invalid entry under an empty extends", "cross-field", `extends: []\nrules: { a: ${emptyText} }`],

  // Valid neighbors.
  ...["require: [hello]", "forbid: [hello]", 'requireMatch: ["^hello"]', 'forbidMatch: ["^hello"]'].map(
    (list): Case => [`text with ${list}`, "ok", `rules: { a: { type: text, ${list} } }`],
  ),
  ["select with parse", "ok", 'rules: { a: { type: forbidden-tokens, tokens: [acme], select: "$", parse: json } }'],
  ["parse without select", "ok", "rules: { a: { type: forbidden-tokens, tokens: [acme], parse: json } }"],
  ["closedWorld with rows", "ok", `rules: { a: { ${table}, closedWorld: true, rows: { one: {} } } }`],
  ["an open table without rows", "ok", `rules: { a: { ${table}, closedWorld: false } }`],
  ["a table without closedWorld", "ok", `rules: { a: { ${table} } }`],

  // Controls: entries no cross-field condition may match.
  ["an option of the wrong type", "other", "rules: { a: { type: forbidden-tokens, tokens: acme } }"],
  ["a closedWorld that is not a boolean", "other", `rules: { a: { ${table}, closedWorld: "true" } }`],
  ["a severity in place of an entry", "other", "rules: { a: warn }"],
  ["an unmatched off", "ok", `rules: { a: off, b: ${text} }`],
  ["an entry without a type", "gap", `rules: { a: { severity: warn }, b: ${text} }`],

  // Mixed names: a later entry of the same file replaces or disables the instance.
  ["an entry replaced under its qualified name", "ok", `rules: { x: { type: text, require: [] }, local/x: ${text} }`],
  ["an entry disabled under its qualified name", "ok", `rules: { y: ${selectOnly}, local/y: off }`],
  ["a table disabled under its qualified name", "ok", `rules: { z: ${closed}, local/z: off }`],
  ["mixed names that leave an invalid entry", "gap", `rules: { a: ${emptyText}, local/b: ${text} }`],

  // Inheritance: the child replaces, completes or disables a parent entry.
  ["a child that replaces a parent entry", "ok", `${child}rules: { x: { tokens: [acme] } }`, `rules: { x: ${selectOnly} }`],
  ["a child that completes a parent entry", "ok", `${child}rules: { x: { require: [hello] } }`, `rules: { x: ${emptyText} }`],
  ["a child that disables a parent entry", "ok", `${child}rules: { x: off }`, `rules: { x: ${closed} }`],
  ["a child with its own invalid entry", "gap", `${child}rules: { a: ${emptyText} }`, `rules: { x: ${text} }`],
  ["a child that empties a parent entry", "gap", `${child}rules: { x: { require: [] } }`, `rules: { x: ${text} }`],
];

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(await realpath(tmpdir()), "xlinter-schema-cross-field-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Whether the schema accepts the file, and whether a rejection names one of the three rules. */
function checkSchema(config: string): { valid: boolean; crossField: boolean } {
  const valid = validate(parse(config));
  const paths = (validate.errors ?? []).map((error) => error.schemaPath);
  return { valid, crossField: paths.some((p) => p.startsWith("#/$defs/crossFieldBuiltinOptions/")) };
}

describe("cross-field option rules in the published schema", () => {
  it("compiles as draft 2020-12 without strict-mode warnings", () => {
    expect(warnings).toEqual([]);
  });

  it.each(cases)("%s: %s", async (_name, verdict, config, base) => {
    const file = path.join(dir, "config.yaml");
    const baseFile = path.join(dir, "base.yaml");
    await writeFile(file, `version: 1\n${config}\n`);
    await writeFile(baseFile, `version: 1\n${base ?? "rules: {}"}\n`);

    const { status, stderr } = spawnSync(process.execPath, [cli, "validate-config", file], { encoding: "utf8" });
    expect({ status, stderr }).toMatchObject({ status: verdict === "ok" ? 0 : 2 });
    expect(checkSchema(`version: 1\n${config}`)).toEqual({
      valid: verdict === "ok" || verdict === "gap",
      crossField: verdict === "cross-field",
    });
    if (verdict === "cross-field") expect(stderr).toContain("config error: invalid options for ");
  });

  it.each([
    ["replaces", selectOnly, "select requires parse"],
    ["completes", emptyText, "at least one of require/forbid/requireMatch/forbidMatch must be non-empty"],
    ["disables", closed, "closedWorld: true requires a non-empty rows table"],
  ])("rejects a parent on its own that a child %s", async (_how, entry, message) => {
    const file = path.join(dir, "parent.yaml");
    const config = `version: 1\nrules: { x: ${entry} }\n`;
    await writeFile(file, config);

    const { status, stderr } = spawnSync(process.execPath, [cli, "validate-config", file], { encoding: "utf8" });
    expect({ status, stderr }).toMatchObject({ status: 2, stderr: expect.stringContaining(message) });
    expect(checkSchema(config)).toEqual({ valid: false, crossField: true });
  });
});
