import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { builtinRules } from "../../src/rule/registry.js";
import { parse } from "yaml";
import { rawConfigSchema, validateRawConfig } from "../../src/config/schema.js";

const schema = JSON.parse(
  readFileSync(new URL("../../schema/xlinter-config.schema.json", import.meta.url), "utf8"),
) as z.core.JSONSchema.BaseSchema;

const builtinOptions = schema.$defs?.["typedBuiltinOptions"];
const builtinOptionsRef = { $ref: "#/$defs/typedBuiltinOptions" };

describe("prototype config keys", () => {
  it.each([
    ["rules: {__proto__: off}", "rules.__proto__"],
    ["rules: {test: {type: nodes, __proto__: 1}}", "rules.test.__proto__"],
    ["adapters: {markdownlint: {rules: {__proto__: off}}}", "adapters.markdownlint.rules.__proto__"],
    ["adapters: {markdownlint: {config: {__proto__: false}}}", "adapters.markdownlint.config.__proto__"],
  ])("rejects %s before parsing drops it", (input, key) => {
    const result = rawConfigSchema.safeParse(parse(`version: 1\n${input}`));
    assert(!result.success);
    expect(result.error.issues).toMatchObject([
      { path: key.split("."), message: expect.stringContaining("__proto__") },
    ]);
  });

  it("keeps literal data, including aliases and cycles", () => {
    const input = parse(`version: 1
rules:
  constructor:
    type: nodes
    assert:
      - {path: "$", eq: &value {__proto__: 1, self: *value}}
      - {path: "$", eq: *value}
`);
    const parsed = rawConfigSchema.parse(input);
    expect(parsed.rules.constructor).toEqual(input.rules.constructor);
  });

  it("reserves the key in editor schemas for rules and table entries", () => {
    const reserved = { propertyNames: { not: { const: "__proto__" } } };
    expect(schema.properties?.rules).toMatchObject({
      default: {},
      propertyNames: { allOf: [reserved.propertyNames] },
      additionalProperties: reserved,
    });
    expect(schema.properties?.adapters).toMatchObject({
      default: {},
      properties: { markdownlint: { properties: { config: reserved, rules: { ...reserved, default: {} } } } },
    });
    expect(schema.$defs?.["ruleType:node-table"]).toMatchObject({
      properties: {
        columns: { ...reserved, default: {} },
        rows: { ...reserved, default: {}, additionalProperties: reserved },
      },
    });
  });
});

describe("published config schema", () => {
  it("checks required options even on control-only entries when inheritance is impossible", () => {
    const qualifiedName = { pattern: "/" };
    expect(schema.if).toEqual({
      properties: {
        extends: { maxItems: 0 },
        rules: {
          anyOf: [
            { propertyNames: { not: qualifiedName } },
            { propertyNames: qualifiedName },
          ],
        },
      },
    });
    expect(schema.then).toEqual({
      properties: { rules: { additionalProperties: builtinOptionsRef } },
    });
  });

  it("allows control-only entries to inherit where a prior definition is possible", () => {
    expect(schema.else).toEqual({
      properties: {
        rules: {
          additionalProperties: {
            if: { not: { propertyNames: { enum: ["type", "severity", "targets", "onEmpty"] } } },
            then: builtinOptionsRef,
          },
        },
      },
    });
  });

  it.each(builtinRules)("applies the built-in $type options schema", ({ type }) => {
    const key = `ruleType:${type}`;
    const definition = schema.$defs?.[key];
    assert(definition?.properties);
    const properties = Object.fromEntries(Object.keys(definition.properties).map((name) => {
      const segment = encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"));
      return [name, { $ref: `#/$defs/${key}/properties/${segment}` }];
    }));

    expect(builtinOptions?.if).toMatchObject({
      type: "object",
      required: ["type"],
      properties: { type: { enum: expect.arrayContaining([type]) } },
    });
    expect(builtinOptions?.then).toMatchObject({
      anyOf: expect.arrayContaining([expect.objectContaining({
        additionalProperties: false,
        ...(definition.required === undefined ? {} : { required: definition.required }),
        properties: expect.objectContaining({ type: { const: type }, ...properties }),
      })]),
    });
  });

  it("constrains engine ranges with a pattern matching only supported syntax", () => {
    const engine = schema.properties?.["engine"];
    assert(typeof engine === "object" && engine !== null && typeof engine.pattern === "string");
    const pattern = new RegExp(engine.pattern);

    for (const valid of ["0.4.0", "=0.4.0", ">=0.1.0", "^0.4.0", ">=0.4.0 <1.0.0", " >=0.1.0 "]) {
      expect(pattern.test(valid), valid).toBe(true);
    }
    for (const invalid of ["", "   ", ">= 0.1.0", "~0.4.0", "0.4.x", "*", ">=0.1.0 || >=1"]) {
      expect(pattern.test(invalid), invalid).toBe(false);
    }
  });

  it("reserves the markdownlint adapter's name and rule ID prefix", () => {
    const namespace = schema.properties?.["namespace"] as z.core.JSONSchema.BaseSchema | undefined;
    expect(namespace?.not).toEqual({ enum: ["markdownlint"] });
    expect(() => validateRawConfig({ version: 1, namespace: "markdownlint" }, "c.yaml")).toThrow(
      expect.objectContaining({
        details: [{
          message: `namespace "markdownlint" is reserved for the markdownlint adapter's rule IDs — choose another namespace`,
          file: "c.yaml",
          path: "namespace",
        }],
      }),
    );
    for (const name of ["markdownlint-extra", "markdown", "lint"]) {
      expect(validateRawConfig({ version: 1, namespace: name }, "c.yaml").namespace).toBe(name);
    }

    const rules = schema.properties?.["rules"] as z.core.JSONSchema.BaseSchema | undefined;
    const propertyNames = rules?.propertyNames as z.core.JSONSchema.BaseSchema | undefined;
    const reserved = new RegExp((propertyNames?.not as { pattern: string }).pattern);
    for (const key of ["markdownlint/MD013", "MarkdownLint/title", "markdownlint/"]) {
      expect(reserved.test(key), key).toBe(true);
      for (const entry of [{ type: "file-name", pattern: "^x" }, "off"]) {
        expect(() => validateRawConfig({ version: 1, rules: { [key]: entry } }, "c.yaml"), key).toThrow(
          expect.objectContaining({
            details: [{
              message: `rule instance "${key}" uses the "markdownlint/" prefix reserved for the markdownlint adapter — set adapter rules under adapters.markdownlint.rules, or name the instance in your own namespace`,
              file: "c.yaml",
              path: `rules.${key}`,
            }],
          }),
        );
      }
    }
    for (const key of ["markdownlint", "MD013", "markdownlint-extra/title", "local/markdownlint"]) {
      expect(reserved.test(key), key).toBe(false);
      expect(Object.keys(validateRawConfig({ version: 1, rules: { [key]: "off" } }, "c.yaml").rules)).toEqual([key]);
    }
  });

  it("accepts kebab-case and qualified plugin rule types and rejects malformed ones", () => {
    const rules = schema.properties?.["rules"] as z.core.JSONSchema.BaseSchema | undefined;
    const ruleEntry = (rules?.additionalProperties as z.core.JSONSchema.BaseSchema | undefined)
      ?.anyOf?.find((e) => e.type === "object");
    const pattern = new RegExp((ruleEntry?.properties?.["type"] as { pattern: string }).pattern);

    for (const valid of [
      "file-name",
      "./pack.js:my-rule",
      "../shared/pack.mjs:my-rule",
      "./my dir/pack.js:my-rule",
      "@acme/rules:my-rule",
      "acme-rules:my-rule",
    ]) {
      expect(pattern.test(valid), valid).toBe(true);
      expect(
        validateRawConfig({ version: 1, rules: { probe: { type: valid } } }, "c.yaml").rules["probe"],
      ).toMatchObject({ type: valid });
    }
    for (const invalid of [":my-rule", "./pack.js:", " ./pack.js:my-rule", "./pack.js :my-rule", "./pack.js:MyRule", "MyRule", "my_rule", "./pack.js"]) {
      expect(pattern.test(invalid), invalid).toBe(false);
      expect(() =>
        validateRawConfig({ version: 1, rules: { probe: { type: invalid } } }, "c.yaml"),
      ).toThrow(/rule type must be kebab-case or <specifier>:<kebab-case>/);
    }
  });
});
