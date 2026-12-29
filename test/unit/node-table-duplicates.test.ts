import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";

async function checkRows(content: string, options: Record<string, unknown>) {
  const root = { absPath: "/virtual", kind: "repo" };
  const target = { root, relPath: "data.yaml", absPath: "/virtual/data.yaml", nodeType: "file" as const };
  const services = realServices();
  const { findings } = await runInstanceForTesting(
    nodeTableRule,
    {
      id: "test/rows",
      type: "node-table",
      enabled: true,
      onEmpty: "na",
      params: {},
      definedIn: "/virtual/.xlinter.yaml",
    },
    nodeTableRule.meta.optionsSchema.parse({ select: "$.rules[*]", key: "$.uid", ...options }),
    root,
    [target],
    { ...services, fs: { ...services.fs, readText: async () => content } },
  );
  return findings;
}

const duplicate = { kind: "other", found: 'duplicate occurrence of "errors"' };
const firstOwner = 'duplicate key "errors" — first defined at $.rules[0]';
const row = "rules: [{uid: errors}]";

describe("node-table duplicate rows", () => {
  it("names the original row for both later occurrences in a single document", async () => {
    const fixture = new URL(
      "../../src/rules/node-table/fixtures/invalid/duplicate-key-first-owner/alerts.yaml",
      import.meta.url,
    );
    const findings = await checkRows(await readFile(fixture, "utf8"), { parse: "yaml" });
    expect(findings).toMatchObject([
      { ...duplicate, message: firstOwner, locator: { line: 3, docPath: "$.rules[1]", nodeId: "errors" } },
      { ...duplicate, message: firstOwner, locator: { line: 4, docPath: "$.rules[2]", nodeId: "errors" } },
    ]);
  });

  it("identifies the first document when the same path occurs in three documents", async () => {
    const findings = await checkRows([row, row, row].join("\n---\n"), { parse: "yaml-multi" });
    const message = firstOwner + " (document 1)";
    expect(findings).toMatchObject([
      { ...duplicate, message, locator: { line: 3, docIndex: 1, docPath: "$.rules[0]", nodeId: "errors" } },
      { ...duplicate, message, locator: { line: 5, docIndex: 2, docPath: "$.rules[0]", nodeId: "errors" } },
    ]);
  });

  it("names the original carrier when decoded rows share a path", async () => {
    const findings = await checkRows(`first: |\n  ${row}\nsecond: |\n  ${row}\n`, {
      parse: "yaml",
      decode: { path: "$.*", as: "yaml" },
    });
    expect(findings).toMatchObject([
      { ...duplicate, message: firstOwner + " in $.first", locator: { embeddedIn: "$.second", line: 4 } },
    ]);
  });

  it.each([
    { prefix: "", owner: 1, duplicateLine: 5 },
    { prefix: "other: true\n---\n", owner: 2, duplicateLine: 7 },
  ])("identifies a repeated carrier in outer document $owner", async ({ prefix, owner, duplicateLine }) => {
    const carrier = `payload: |\n  ${row}\n`;
    const findings = await checkRows(`${prefix}${carrier}---\n${carrier}`, {
      parse: "yaml-multi",
      decode: { path: "$.payload", as: "yaml" },
    });
    expect(findings).toMatchObject([
      { ...duplicate, message: `${firstOwner} in $.payload (document ${owner})` },
    ]);
    expect(findings[0]?.locator).toEqual({
      file: "data.yaml", docPath: "$.rules[0]", embeddedIn: "$.payload",
      line: duplicateLine, column: 11, nodeId: "errors",
    });
  });

  it("accepts distinct keys at the same path in different documents", async () => {
    const findings = await checkRows(`${row}\n---\nrules: [{uid: warnings}]`, { parse: "yaml-multi" });
    expect(findings).toEqual([]);
  });
});
