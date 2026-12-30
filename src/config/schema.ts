import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { adapterNamed, adapterPrefixOf } from "../adapters/names.js";
import { ENGINE_RANGE_PATTERN, formatEngineRangeError } from "./engine-range.js";
import { configMapping } from "./mapping.js";
import type { RawConfig, RawRuleEntry } from "./types.js";
import { XlinterConfigError } from "./types.js";

const severity = z.enum(["error", "warn", "note"]);

const CONTROL_KEYS = new Set(["type", "severity", "targets", "onEmpty"]);

const ruleEntry = z
  .looseObject({
    type: z
      .string()
      .regex(
        /^(?:\S(?:.*\S)?:)?[a-z0-9][a-z0-9-]*$/,
        "rule type must be kebab-case or <specifier>:<kebab-case>",
      )
      .optional(),
    severity: severity.optional(),
    targets: z
      .strictObject({
        include: z.array(z.string()).optional(),
        exclude: z.array(z.string()).optional(),
      })
      .optional(),
    onEmpty: z.enum(["na", "warn", "error"]).optional(),
  });

// Inspect the original mapping so an alias of the rule itself points back to this entry.
// After Zod copies the entry the same edge would look like a reference to a new object.
const ruleSetting = z.preprocess((entry, ctx) => {
  if (entry !== null && typeof entry === "object") {
    const path = optionCyclePath(entry);
    if (path) {
      ctx.addIssue({
        code: "custom",
        path,
        message: "cyclic rule option - replace the recursive alias with a finite value",
      });
    }
  }
  return entry;
}, configMapping(z.union([ruleEntry, z.literal("off")])));

// YAML !!omap and !!set may contain aliases even where Object.entries sees no keys.
function* children(value: object): Generator<[string | number, unknown]> {
  if (Array.isArray(value)) {
    yield* value.entries();
  } else if (value instanceof Map) {
    let index = 0;
    for (const [key, item] of value) {
      yield [`key[${index}]`, key];
      yield [typeof key === "string" ? key : index, item];
      index++;
    }
  } else if (value instanceof Set) {
    let index = 0;
    for (const item of value) yield [index++, item];
  } else if (!ArrayBuffer.isView(value)) {
    yield* Object.entries(value);
  }
}

/** Only an edge back to the current path closes a cycle. Visit shared subtrees once. */
function optionCyclePath(entry: object): (string | number)[] | undefined {
  const state = new Map<object, "active" | "done">([[entry, "active"]]);
  const stack = [{ value: entry, iterator: children(entry) }];
  const path: (string | number)[] = [];
  for (;;) {
    const frame = stack.at(-1);
    if (!frame) return undefined;
    const next = frame.iterator.next();
    if (next.done) {
      state.set(frame.value, "done");
      stack.pop();
      path.pop();
      continue;
    }
    const [key, value] = next.value;
    if (frame.value === entry && typeof key === "string" && CONTROL_KEYS.has(key)) continue;
    if (value === null || typeof value !== "object") continue;
    const seen = state.get(value);
    if (seen === "active") return [...path, key];
    if (seen === "done") continue;
    state.set(value, "active");
    path.push(key);
    stack.push({ value, iterator: children(value) });
  }
}

// A key containing "/" names a full instance ID, so an adapter's prefix would make an instance
// whose ID collides with the adapter's findings.
const ruleKey = z.string().refine((key) => adapterPrefixOf(key) === undefined, {
  error: (iss) => {
    const adapter = adapterPrefixOf(String(iss.input));
    return `rule instance "${String(iss.input)}" uses the "${adapter}/" prefix reserved for the ${adapter} adapter — set adapter rules under adapters.${adapter}.rules, or name the instance in your own namespace`;
  },
});

const inlineMarkdownlintKey = z.string()
  .refine((key) => key !== "extends", {
    message: "markdownlint only resolves extends in files. Move these settings to a file and use config: .markdownlint.yaml",
  })
  .meta({ not: { const: "extends" } });

// Keys a layer inherits when it omits them carry no default here: mergeConfigs
// applies their defaults once, after merging, so an omitted key keeps the
// value an extended layer set.
const markdownlintAdapter = z.strictObject({
  config: configMapping(z.union([z.string(), z.record(inlineMarkdownlintKey, z.unknown())])).optional(),
  severity: severity.optional(),
  rules: configMapping(z.record(z.string(), z.union([severity, z.literal("off")]))).prefault({}),
  onUnavailable: z.enum(["error", "skipped"]).optional(),
});

export const rawConfigSchema = z.strictObject({
  version: z.literal(1),
  engine: z
    .string()
    .regex(ENGINE_RANGE_PATTERN, {
      error: (iss) => (typeof iss.input === "string" ? formatEngineRangeError(iss.input) : undefined),
    })
    .optional(),
  namespace: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, "namespace must be kebab-case")
    .refine((name) => adapterNamed(name) === undefined, {
      error: (iss) =>
        `namespace "${String(iss.input)}" is reserved for the ${String(iss.input)} adapter's rule IDs — choose another namespace`,
    })
    .default("local"),
  extends: z.array(z.string()).default([]),
  roots: z
    .array(z.strictObject({ path: z.string(), kind: z.string().default("repo") }))
    .optional(),
  discovery: z.enum(["auto", "tracked", "walk"]).optional(),
  ignore: z.array(z.string()).default([]),
  // Input defaults survive JSON Schema conversion when a mapping uses preprocessing.
  rules: configMapping(z.record(ruleKey, ruleSetting)).prefault({}),
  exemptions: z
    .array(
      z.strictObject({
        rule: z.string(),
        file: z.string(),
        root: z.string().min(1).optional(),
        reason: z.string().min(1),
        issue: z.string().optional(),
      }),
    )
    .default([]),
  adapters: z.strictObject({ markdownlint: markdownlintAdapter.optional() }).prefault({}),
  plugins: z.array(z.string()).default([]),
});

type Issue = z.core.$ZodIssue;

/** The issue with which a union branch rejects the input outright; undefined once it got further. */
function rejection(branch: Issue[]) {
  return branch.find(
    (i): i is z.core.$ZodIssueInvalidType | z.core.$ZodIssueInvalidValue =>
      i.path.length === 0 && (i.code === "invalid_type" || i.code === "invalid_value"),
  );
}

/** One zod issue as the messages to report, each with its full path. */
export function flattenIssue(
  issue: Issue,
  prefix: PropertyKey[] = [],
): { message: string; path: PropertyKey[] }[] {
  const path = [...prefix, ...issue.path];
  // A record key's own message is nested under zod's generic "Invalid key in record".
  if (
    issue.code === "invalid_key" &&
    issue.message === `Invalid key in ${issue.origin}` &&
    Array.isArray(issue.issues) &&
    issue.issues.length > 0
  ) {
    return [{ message: issue.issues.map((k) => k.message).join("; "), path }];
  }
  if (
    issue.code !== "invalid_union" ||
    issue.message !== "Invalid input" ||
    !Array.isArray(issue.errors) ||
    issue.errors.length === 0
  ) {
    return [{ message: issue.message, path }];
  }
  // Zod reports a failed union as a bare "Invalid input" and keeps each branch's issues aside.
  // A branch that accepted the kind of value knows which key is wrong.
  const rejections = issue.errors.map(rejection);
  const entered = issue.errors.filter((_, n) => rejections[n] === undefined);
  if (entered.length > 0) {
    const flattened = entered.flatMap((branch) => branch.flatMap((i) => flattenIssue(i, path)));
    // Branches that share a key report the same error for it.
    const distinct = flattened.filter(
      (error, n) => flattened.findIndex((other) => isDeepStrictEqual(other, error)) === n,
    );
    if (distinct.length > 0) return distinct;
  }
  // No branch did, so say what each one accepts.
  const outright = rejections.filter((r) => r !== undefined);
  const expected = [
    ...new Set(
      outright.flatMap((r) =>
        r.code === "invalid_type"
          ? [r.expected]
          : r.values.map((v) => (typeof v === "string" ? JSON.stringify(v) : String(v))),
      ),
    ),
  ];
  if (expected.length === 0) return [{ message: issue.message, path }];
  return [{
    message: outright.every((r) => r.code === "invalid_value")
      ? `Invalid option: expected one of ${expected.join("|")}`
      : `Invalid input: expected ${expected.join(" or ")}`,
    path,
  }];
}

/** Validate one parsed config document; zod issues become positioned config errors. */
export function validateRawConfig(data: unknown, file: string): RawConfig {
  const parsed = rawConfigSchema.safeParse(data);
  if (!parsed.success) {
    throw new XlinterConfigError(
      parsed.error.issues.flatMap((i) => flattenIssue(i)).map(({ message, path }) => ({
        message,
        file,
        ...(path.length ? { path: path.join(".") } : {}),
      })),
    );
  }
  const v = parsed.data;
  const rules: Record<string, RawRuleEntry | "off"> = {};
  for (const [name, entry] of Object.entries(v.rules)) {
    if (entry === "off") {
      rules[name] = "off";
      continue;
    }
    const params: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(entry)) {
      if (!CONTROL_KEYS.has(k)) params[k] = val;
    }
    const raw: RawRuleEntry = { params };
    if (entry.type !== undefined) raw.type = entry.type;
    if (entry.severity !== undefined) raw.severity = entry.severity;
    if (entry.targets !== undefined) {
      raw.targets = {
        ...(entry.targets.include !== undefined ? { include: entry.targets.include } : {}),
        ...(entry.targets.exclude !== undefined ? { exclude: entry.targets.exclude } : {}),
      };
    }
    if (entry.onEmpty !== undefined) raw.onEmpty = entry.onEmpty;
    rules[name] = raw;
  }
  const markdownlint = v.adapters.markdownlint;
  const cfg: RawConfig = {
    version: v.version,
    namespace: v.namespace,
    extends: v.extends,
    ignore: v.ignore,
    rules,
    exemptions: v.exemptions.map((e) => ({
      rule: e.rule,
      file: e.file,
      reason: e.reason,
      ...(e.root !== undefined ? { root: e.root } : {}),
      ...(e.issue !== undefined ? { issue: e.issue } : {}),
    })),
    adapters: markdownlint
      ? {
          markdownlint: {
            rules: markdownlint.rules,
            ...(markdownlint.severity !== undefined ? { severity: markdownlint.severity } : {}),
            ...(markdownlint.onUnavailable !== undefined
              ? { onUnavailable: markdownlint.onUnavailable }
              : {}),
            ...(markdownlint.config !== undefined ? { config: markdownlint.config } : {}),
          },
        }
      : {},
    plugins: v.plugins,
    file,
  };
  if (v.engine !== undefined) cfg.engine = v.engine;
  if (v.roots !== undefined) cfg.roots = v.roots;
  if (v.discovery !== undefined) cfg.discovery = v.discovery;
  return cfg;
}
