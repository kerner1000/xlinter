import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { builtinRules } from "../../src/rule/registry.js";

const schema = JSON.parse(
  readFileSync(new URL("../../schema/xlinter-config.schema.json", import.meta.url), "utf8"),
) as z.core.JSONSchema.BaseSchema;

const builtinOptions = schema.$defs?.["typedBuiltinOptions"];
const builtinOptionsRef = { $ref: "#/$defs/typedBuiltinOptions" };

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
});
