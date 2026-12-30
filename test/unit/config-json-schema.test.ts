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

  it("keeps literal data and shared acyclic aliases", () => {
    const input = parse(`version: 1
rules:
  constructor:
    type: nodes
    assert:
      - {path: "$", eq: &value {__proto__: 1}}
      - {path: "$", eq: *value}
      - {path: "$", eq: *value}
`);
    const parsed = rawConfigSchema.parse(input);
    expect(parsed.rules.constructor).toEqual(input.rules.constructor);
    const assertions = parsed.rules["constructor"];
    assert(assertions && assertions !== "off");
    const values = assertions["assert"] as { eq: unknown }[];
    expect(values[1]?.eq).toBe(values[0]?.eq);
    expect(values[2]?.eq).toBe(values[0]?.eq);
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

describe("cyclic rule options", () => {
  it("points directly to an alias of the enclosing rule", () => {
    const input = parse("version: 1\nrules: {shape: &r {type: nodes, assert: [{path: '$', eq: *r}]}}");
    const result = rawConfigSchema.safeParse(input);
    assert(!result.success);
    expect(result.error.issues).toMatchObject([{ path: ["rules", "shape", "assert", 0, "eq"] }]);
  });

  it.each([
    ["&v {__proto__: *v}", ["__proto__"]],
    ["&v [*v]", [0]],
    ["&v {child: [{parent: *v}]}", ["child", 0, "parent"]],
    ["&v !!omap [x: *v]", ["x"]],
    ["&v !!omap [*v : x]", ["key[0]"]],
    ["&v !!set { ? *v }", [0]],
    ["&v !!pairs [x: *v]", [0, "x"]],
  ] as const)("points to the back reference in %s", (option, suffix) => {
    const input = parse(`version: 1\nrules:\n  shape:\n    type: nodes\n    assert: [{path: "$", eq: ${option}}]`);
    const result = rawConfigSchema.safeParse(input);
    assert(!result.success);
    expect(result.error.issues).toMatchObject([{
      path: ["rules", "shape", "assert", 0, "eq", ...suffix],
      message: expect.stringContaining("cyclic rule option"),
    }]);
  });
});

describe("published config schema", () => {
  it("declares $schema only on the root schema object", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");

    const invalidPaths: string[] = [];
    const escape = (segment: string): string => segment.replaceAll("~", "~0").replaceAll("/", "~1");
    const visit = (value: unknown, pointer: string): void => {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          visit(value[i], `${pointer}/${i}`);
        }
        return;
      }
      if (typeof value !== "object" || value === null) return;
      const record = value as Record<string, unknown>;
      if (pointer !== "" && "$schema" in record && typeof record["$id"] !== "string") {
        invalidPaths.push(pointer);
      }
      for (const [key, child] of Object.entries(record)) {
        if (key === "properties" || key === "$defs") {
          if (typeof child === "object" && child !== null && !Array.isArray(child)) {
            for (const [entryKey, entrySchema] of Object.entries(child as Record<string, unknown>)) {
              visit(entrySchema, `${pointer}/${key}/${escape(entryKey)}`);
            }
          }
          continue;
        }
        visit(child, `${pointer}/${escape(key)}`);
      }
    };

    visit(schema, "");
    expect(invalidPaths).toEqual([]);
  });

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

  it("reserves extends only on the inline markdownlint config object", () => {
    expect(schema.properties?.adapters).toMatchObject({
      properties: { markdownlint: { properties: { config: {
        anyOf: [{ type: "string" }, { type: "object", propertyNames: { not: { const: "extends" } } }],
      } } } },
    });
    for (const config of ["extends", { MD013: { extends: true } }, { extendsExtra: false }]) {
      expect(rawConfigSchema.safeParse({ version: 1, adapters: { markdownlint: { config } } }).success).toBe(true);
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
