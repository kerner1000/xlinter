import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRule, type DefineRuleInput } from "../../src/index.js";

function validInput(overrides?: {
  type?: string;
  meta?: Partial<DefineRuleInput<unknown>["meta"]>;
}): DefineRuleInput<unknown> {
  return {
    type: overrides?.type ?? "example-rule",
    meta: {
      summary: "Check an example invariant",
      docs: "/tmp/example-rule.md",
      defaultSeverity: "error",
      remediation: "Fix the reported invariant violation.",
      optionsSchema: z.strictObject({}),
      ...overrides?.meta,
    },
    check() {},
  };
}

describe("defineRule", () => {
  it.each([
    ["empty string", ""],
    ["leading hyphen", "-bad-rule"],
    ["uppercase letters", "BadRule"],
    ["underscore", "bad_rule"],
    ["whitespace", "bad rule"],
    ["slash", "bad/rule"],
    ["colon", "pkg:rule"],
  ])("rejects non-kebab-case type (%s)", (_label, badType) => {
    expect(() => defineRule(validInput({ type: badType }))).toThrowError(
      `rule type "${badType}" must be kebab-case`,
    );
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   \t\n "],
  ])("rejects missing summary (%s)", (_label, summary) => {
    expect(() => defineRule(validInput({ meta: { summary } }))).toThrowError(
      'rule type "example-rule" needs a non-empty summary',
    );
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", " \t\r\n "],
  ])("rejects missing remediation (%s)", (_label, remediation) => {
    expect(() => defineRule(validInput({ meta: { remediation } }))).toThrowError(
      'rule type "example-rule" needs a non-empty default remediation',
    );
  });

  it("builds a descriptor with string docs, default onUnobservable, and omitted optional fields", () => {
    const schema = z.strictObject({ flag: z.boolean().default(false) });
    const check = () => {};
    const rule = defineRule({
      type: "0-valid-rule",
      meta: {
        summary: "Validate example files",
        docs: "/opt/docs/0-valid-rule.md",
        defaultSeverity: "warn",
        remediation: "Update the file to match policy.",
        optionsSchema: schema,
      },
      check,
    });

    expect(rule.type).toBe("0-valid-rule");
    expect(rule.check).toBe(check);
    expect(rule.meta).toEqual({
      summary: "Validate example files",
      docsFile: "/opt/docs/0-valid-rule.md",
      defaultSeverity: "warn",
      remediation: "Update the file to match policy.",
      onUnobservable: "error",
      optionsSchema: schema,
    });
    expect("requires" in rule.meta).toBe(false);
    expect("aliases" in rule.meta).toBe(false);
  });

  it("converts file URL docs and preserves explicit onUnobservable, requires, and aliases", () => {
    const docUrl = new URL("../../docs/rules/text.md", import.meta.url);
    const rule = defineRule(
      validInput({
        type: "a",
        meta: {
          docs: docUrl,
          defaultSeverity: "note",
          onUnobservable: "skipped",
          requires: ["git"],
          aliases: ["example-alias"],
        },
      }),
    );

    expect(rule.meta.docsFile).toBe(fileURLToPath(docUrl));
    expect(rule.meta.defaultSeverity).toBe("note");
    expect(rule.meta.onUnobservable).toBe("skipped");
    expect(rule.meta.requires).toEqual(["git"]);
    expect(rule.meta.aliases).toEqual(["example-alias"]);
  });
});
