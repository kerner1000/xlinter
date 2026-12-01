/**
 * Emit schema/xlinter-config.schema.json from the zod source of truth.
 * The generated file is committed and published (`xlinter/schema.json`);
 * CI fails when the committed schema is stale.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";
import { rawConfigSchema } from "../config/schema.js";
import { builtinRules } from "../rule/registry.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const conversionOptions = {
  target: "draft-2020-12",
  io: "input",
  unrepresentable: "any",
} as const;
const schema = z.toJSONSchema(rawConfigSchema, conversionOptions);

schema["$id"] = "https://github.com/kerner1000/xlinter/blob/main/schema/xlinter-config.schema.json";
schema["title"] = "xlinter configuration (.xlinter.yaml)";

const rules = schema.properties?.["rules"];
const ruleEntry = typeof rules === "object" && typeof rules.additionalProperties === "object"
  ? rules.additionalProperties.anyOf?.find((entry) => entry.type === "object")
  : undefined;
if (!ruleEntry?.properties) throw new Error("Expected an object schema for rule entries");

const controlNames = Object.keys(ruleEntry.properties);
const allowedControls = Object.fromEntries(controlNames.map((name) => [name, true]));
const defs = (schema.$defs ??= {});
const builtinEntries: z.core.JSONSchema.BaseSchema[] = [];
for (const rule of builtinRules) {
  const definition = `ruleType:${rule.type}`;
  const options = z.toJSONSchema(rule.meta.optionsSchema, conversionOptions);
  if (options.type !== "object" || !options.properties) {
    throw new Error(`Expected an object options schema for ${rule.type}`);
  }
  defs[definition] = options;

  // Reference individual options so the flat entry can also contain control fields.
  const optionProperties = Object.fromEntries(Object.keys(options.properties).map((name) => {
    const pointerSegment = encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"));
    return [name, { $ref: `#/$defs/${definition}/properties/${pointerSegment}` }];
  }));
  builtinEntries.push({
    properties: { ...allowedControls, type: { const: rule.type }, ...optionProperties },
    ...(options.required === undefined ? {} : { required: options.required }),
    additionalProperties: false,
  });
}

// An entry with only control fields can inherit all its options. Supplying
// any option replaces the full option set, which must then be complete.
ruleEntry.if = {
  required: ["type"],
  properties: { type: { enum: builtinRules.map((rule) => rule.type) } },
  not: { propertyNames: { enum: controlNames } },
};
ruleEntry.then = { anyOf: builtinEntries };

const outPath = path.join(repoRoot, "schema", "xlinter-config.schema.json");
mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(schema, null, 2) + "\n");
process.stdout.write(`wrote ${outPath}\n`);
