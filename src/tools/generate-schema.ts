/**
 * Emit schema/xlinter-config.schema.json from the zod source of truth.
 * The generated file is committed and published (`xlinter/schema.json`);
 * CI fails when the committed schema is stale.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";
import { ADAPTER_NAMES } from "../adapters/names.js";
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

// The refinements that reserve adapter names do not convert, so state them for editors.
// JSON Schema patterns have no case-insensitive flag, so each letter becomes a class. Adapter
// names are kebab-case, and digits and "-" match themselves outside a class.
const caseless = (name: string): string =>
  [...name].map((c) => (/[a-z]/.test(c) ? `[${c}${c.toUpperCase()}]` : c)).join("");
const namespaceProperty = schema.properties?.["namespace"];
if (typeof namespaceProperty !== "object" || typeof rules !== "object" || typeof rules.propertyNames !== "object") {
  throw new Error("Expected object schemas for namespace and rules");
}
namespaceProperty.not = { enum: [...ADAPTER_NAMES] };
rules.propertyNames = {
  type: "string",
  allOf: [rules.propertyNames],
  not: { pattern: `^(?:${ADAPTER_NAMES.map(caseless).join("|")})/` },
};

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
  delete options.$schema;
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

const builtinOptionsRef = { $ref: "#/$defs/typedBuiltinOptions" };
defs["typedBuiltinOptions"] = {
  if: {
    type: "object",
    required: ["type"],
    properties: { type: { enum: builtinRules.map((rule) => rule.type) } },
  },
  then: { anyOf: builtinEntries },
};

// With no parent layers and only one form of rule name, each entry has a
// distinct instance ID. Mixed names can refer to the same ID (doc, local/doc).
const qualifiedName = { pattern: "/" };
const distinctInstances = {
  properties: {
    extends: { maxItems: 0 },
    rules: {
      anyOf: [
        { propertyNames: { not: qualifiedName } },
        { propertyNames: qualifiedName },
      ],
    },
  },
};
schema.if = distinctInstances;
schema.then = {
  properties: { rules: { additionalProperties: builtinOptionsRef } },
};
// Supplying any option replaces the whole option set, even in an override.
schema.else = {
  properties: {
    rules: {
      additionalProperties: {
        if: { not: { propertyNames: { enum: controlNames } } },
        then: builtinOptionsRef,
      },
    },
  },
};

// Option rules that span several keys are refinements, which do not convert. State them only for
// distinct instances: elsewhere another entry can replace or disable this one, and the linter
// checks the merged options. Each condition names the type and the key that triggers the rule, so
// "off" and entries of other types never match.
const entryOf = (type: string, required: string[], options: string[]): z.core.JSONSchema.BaseSchema => {
  const known = defs[`ruleType:${type}`]?.properties;
  for (const name of [...required, ...options]) {
    if (known?.[name] === undefined) throw new Error(`Expected option ${name} on ${type}`);
  }
  return { type: "object", required: ["type", ...required], properties: { type: { const: type } } };
};
const textLists = ["require", "forbid", "requireMatch", "forbidMatch"];
const closedNodeTable = entryOf("node-table", ["closedWorld"], ["rows"]);
defs["crossFieldBuiltinOptions"] = {
  allOf: [
    {
      if: entryOf("text", [], textLists),
      then: {
        anyOf: textLists.map((name) => ({ required: [name], properties: { [name]: { minItems: 1 } } })),
      },
    },
    { if: entryOf("forbidden-tokens", ["select"], ["parse"]), then: { required: ["parse"] } },
    {
      if: { ...closedNodeTable, properties: { ...closedNodeTable.properties, closedWorld: { const: true } } },
      then: { required: ["rows"], properties: { rows: { minProperties: 1 } } },
    },
  ],
};
schema.allOf = [
  {
    if: distinctInstances,
    then: {
      properties: { rules: { additionalProperties: { $ref: "#/$defs/crossFieldBuiltinOptions" } } },
    },
  },
];

const outPath = path.join(repoRoot, "schema", "xlinter-config.schema.json");
mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(schema, null, 2) + "\n");
process.stdout.write(`wrote ${outPath}\n`);
