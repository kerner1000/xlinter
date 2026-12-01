import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { builtinRules } from "../../src/rule/registry.js";

const schema = JSON.parse(
  readFileSync(new URL("../../schema/xlinter-config.schema.json", import.meta.url), "utf8"),
) as z.core.JSONSchema.BaseSchema;

const rules = schema.properties?.["rules"];
const ruleEntry = typeof rules === "object" && typeof rules.additionalProperties === "object"
  ? rules.additionalProperties.anyOf?.find((entry) => entry.type === "object")
  : undefined;

describe("published config schema", () => {
  it.each(builtinRules)("applies the built-in $type options schema", ({ type }) => {
    const key = `ruleType:${type}`;
    const definition = schema.$defs?.[key];
    assert(definition?.properties);
    const properties = Object.fromEntries(Object.keys(definition.properties).map((name) => {
      const segment = encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"));
      return [name, { $ref: `#/$defs/${key}/properties/${segment}` }];
    }));

    expect(ruleEntry?.if).toMatchObject({
      required: ["type"],
      properties: { type: { enum: expect.arrayContaining([type]) } },
    });
    expect(ruleEntry?.then).toMatchObject({
      anyOf: expect.arrayContaining([expect.objectContaining({
        additionalProperties: false,
        ...(definition.required === undefined ? {} : { required: definition.required }),
        properties: expect.objectContaining({ type: { const: type }, ...properties }),
      })]),
    });
  });
});
