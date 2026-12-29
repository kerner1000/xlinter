import path from "node:path";
import { pathToFileURL } from "node:url";
import { describeThrownReason } from "./describe-thrown.js";
import { SEVERITIES } from "./report-input.js";
import type { RuleDescriptor } from "./types.js";
import { adapterNamed, adapterPrefixOf } from "../adapters/names.js";
import { resolvePackageSpecifier } from "../config/package-specifier.js";
import { RULE_TYPE_PATTERN } from "../config/schema.js";
import { XlinterConfigError, type ResolvedPlugin } from "../config/types.js";
import { crossFileRule } from "../rules/cross-file/rule.js";
import { fileNameRule } from "../rules/file-name/rule.js";
import { filePairingRule } from "../rules/file-pairing/rule.js";
import { firstHeadingRule } from "../rules/first-heading/rule.js";
import { forbiddenTokensRule } from "../rules/forbidden-tokens/rule.js";
import { indexCompletenessRule } from "../rules/index-completeness/rule.js";
import { nodesRule } from "../rules/nodes/rule.js";
import { nodeTableRule } from "../rules/node-table/rule.js";
import { textRule } from "../rules/text/rule.js";

export const builtinRules: readonly RuleDescriptor<never>[] = [
  crossFileRule,
  fileNameRule,
  filePairingRule,
  firstHeadingRule,
  forbiddenTokensRule,
  indexCompletenessRule,
  nodesRule,
  nodeTableRule,
  textRule,
] as unknown as RuleDescriptor<never>[];

const KEBAB_CASE = /^[a-z0-9][a-z0-9-]*$/;
const ON_UNOBSERVABLE = new Set<unknown>(["skipped", "error"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasSafeParse(value: unknown): boolean {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  );
}

/**
 * Validate a plugin-exported rule descriptor at load time so malformed hand-built rules fail
 * with a config error (exit 2) rather than crashing later with TypeError (exit 3).
 */
function validatePluginRule(
  entry: unknown,
  spec: string,
  configFile: string,
): RuleDescriptor<unknown> {
  if (
    !isRecord(entry) ||
    entry["type"] === undefined ||
    entry["type"] === null ||
    typeof entry["check"] !== "function" ||
    !isRecord(entry["meta"])
  ) {
    throw XlinterConfigError.single(
      `plugin "${spec}" exported something that is not a rule descriptor — use defineRule()`,
      { file: configFile },
    );
  }
  const ruleType = entry["type"];
  if (typeof ruleType !== "string" || !KEBAB_CASE.test(ruleType)) {
    throw XlinterConfigError.single(
      `rule type "${String(ruleType)}" in plugin "${spec}" must be kebab-case`,
      { file: configFile },
    );
  }

  const meta = entry["meta"];
  const problems: string[] = [];
  if (typeof meta["summary"] !== "string" || meta["summary"].trim().length === 0) {
    problems.push("meta.summary must be a non-empty string");
  }
  if (typeof meta["docsFile"] !== "string") {
    problems.push("meta.docsFile must be a string");
  }
  if (!SEVERITIES.includes(meta["defaultSeverity"])) {
    problems.push('meta.defaultSeverity must be "error", "warn", or "note"');
  }
  if (typeof meta["remediation"] !== "string" || meta["remediation"].trim().length === 0) {
    problems.push("meta.remediation must be a non-empty string");
  }
  if (!ON_UNOBSERVABLE.has(meta["onUnobservable"])) {
    problems.push('meta.onUnobservable must be "skipped" or "error"');
  }
  if (!hasSafeParse(meta["optionsSchema"])) {
    problems.push("meta.optionsSchema must provide a safeParse function");
  }
  if (meta["aliases"] !== undefined && !isStringArray(meta["aliases"])) {
    problems.push("meta.aliases must be an array of strings");
  }
  if (meta["requires"] !== undefined && !isStringArray(meta["requires"])) {
    problems.push("meta.requires must be an array of strings");
  }
  if (problems.length > 0) {
    throw new XlinterConfigError(
      problems.map((problem) => ({
        message: `invalid rule descriptor "${ruleType}" in plugin "${spec}": ${problem} — use defineRule()`,
        file: configFile,
      })),
    );
  }

  return entry as unknown as RuleDescriptor<unknown>;
}

/**
 * The descriptor to register under a plugin rule's qualified type. A spread copies only own
 * enumerable properties, so it loses a `check` or `meta` that a class defines. Such a rule is
 * called on the exported object, where its helper methods and private fields work.
 */
function qualifyRule(rule: RuleDescriptor<unknown>, type: string): RuleDescriptor<unknown> {
  const copy = { ...rule, type };
  if (Object.hasOwn(copy, "check") && Object.hasOwn(copy, "meta")) return copy;
  return { type, meta: rule.meta, check: (ctx) => rule.check(ctx) };
}

export interface Registry {
  /** type id (canonical) → descriptor */
  types: Map<string, RuleDescriptor<unknown>>;
  /** alias → canonical type id */
  aliases: Map<string, string>;
  /**
   * Type id or alias → the config whose plugin claimed it. Types and aliases share one
   * namespace, so a name has at most one origin; built-in names have none.
   */
  origins: Map<string, string>;
  /**
   * Alias → the descriptor a plugin exported for it. One module declared under two specifiers
   * registers its rules once per specifier, and the second claim on an alias by the same
   * descriptor is skipped rather than reported as a collision.
   */
  aliasSources: Map<string, RuleDescriptor<unknown>>;
}

export function builtinRegistry(): Registry {
  const registry: Registry = {
    types: new Map(),
    aliases: new Map(),
    origins: new Map(),
    aliasSources: new Map(),
  };
  for (const rule of builtinRules) addRule(registry, rule as RuleDescriptor<unknown>);
  return registry;
}

function addRule(
  registry: Registry,
  rule: RuleDescriptor<unknown>,
  configFile?: string,
  source: RuleDescriptor<unknown> = rule,
  plugin?: string,
): void {
  const where = configFile !== undefined ? { file: configFile } : {};
  const at = (name: string, prefix: string): string => {
    const origin = registry.origins.get(name);
    return origin !== undefined ? ` (${prefix} ${origin})` : "";
  };

  if (registry.types.has(rule.type)) {
    throw XlinterConfigError.single(
      `duplicate rule type "${rule.type}"${at(rule.type, "first registered by")}`,
      where,
    );
  }
  const aliasOwner = registry.aliases.get(rule.type);
  if (aliasOwner !== undefined) {
    throw XlinterConfigError.single(
      `rule type "${rule.type}" conflicts with alias "${rule.type}" of "${aliasOwner}"${at(rule.type, "first registered by")}`,
      where,
    );
  }

  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const alias of rule.meta.aliases ?? []) {
    const adapter = adapterNamed(alias) ?? adapterPrefixOf(alias);
    if (adapter !== undefined) {
      throw XlinterConfigError.single(
        `rule alias "${alias}" for "${rule.type}" is reserved for the ${adapter} adapter — choose another alias`,
        where,
      );
    }
    if (!RULE_TYPE_PATTERN.test(alias)) {
      throw XlinterConfigError.single(
        `rule alias "${alias}" for rule "${source.type}"${plugin !== undefined ? ` in plugin "${plugin}"` : ""} must be kebab-case or <specifier>:<kebab-case>`,
        where,
      );
    }
    if (alias === rule.type || registry.types.has(alias)) {
      throw XlinterConfigError.single(
        `rule alias "${alias}" for "${rule.type}" conflicts with rule type "${alias}"${at(alias, "registered by")}`,
        where,
      );
    }
    if (seen.has(alias)) {
      throw XlinterConfigError.single(`duplicate rule alias "${alias}" for "${rule.type}"`, where);
    }
    seen.add(alias);
    const owner = registry.aliases.get(alias);
    if (owner !== undefined && registry.aliasSources.get(alias) === source) continue;
    if (owner !== undefined) {
      const origin = registry.origins.get(alias);
      throw XlinterConfigError.single(
        `duplicate rule alias "${alias}" for "${rule.type}" (already claimed by "${owner}"${origin !== undefined ? ` in ${origin}` : ""})`,
        where,
      );
    }
    aliases.push(alias);
  }

  registry.types.set(rule.type, rule);
  for (const alias of aliases) {
    registry.aliases.set(alias, rule.type);
    registry.aliasSources.set(alias, source);
  }
  if (configFile !== undefined) {
    for (const name of [rule.type, ...aliases]) registry.origins.set(name, configFile);
  }
}

/**
 * The URL to import for a plugin specifier. Local paths and package names both resolve from
 * the config that declares the plugin; a URL is already absolute.
 */
function pluginUrl(spec: string, configFile: string): string {
  if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) {
    return pathToFileURL(path.resolve(path.dirname(configFile), spec)).href;
  }
  if (URL.canParse(spec)) return spec;
  try {
    return resolvePackageSpecifier(spec, configFile).href;
  } catch (e) {
    throw XlinterConfigError.single(
      `cannot resolve plugin "${spec}" from the config that declares it: ${(e as Error).message}`,
      { file: configFile },
    );
  }
}

/**
 * Load plugin rule packs. A plugin is an ESM module (see `pluginUrl` for how it is found)
 * whose default export or `rules` export is an array of RuleDescriptors. Plugin type ids
 * are qualified with the specifier (`<spec>:<type>`) so collisions with builtins are
 * impossible.
 */
export async function loadPlugins(
  registry: Registry,
  plugins: readonly ResolvedPlugin[],
): Promise<void> {
  const modulesBySpecifier = new Map<string, Set<Record<string, unknown>>>();
  for (const { specifier: spec, definedIn: configFile } of plugins) {
    const url = pluginUrl(spec, configFile);
    let mod: Record<string, unknown>;
    try {
      mod = (await import(url)) as Record<string, unknown>;
    } catch (e) {
      throw XlinterConfigError.single(
        `cannot load plugin "${spec}": ${describeThrownReason(e)}`,
        { file: configFile },
      );
    }

    // Node returns the same module namespace for imports of the same module.
    // Keep distinct specifiers because they qualify the published rule type IDs.
    const modules = modulesBySpecifier.get(spec) ?? new Set();
    if (modules.has(mod)) continue;
    modules.add(mod);
    modulesBySpecifier.set(spec, modules);

    const exported = (mod["rules"] ?? mod["default"]) as unknown;
    if (!Array.isArray(exported) || exported.length === 0) {
      throw XlinterConfigError.single(
        `plugin "${spec}" must export a non-empty \`rules\` array (or default export) of rule descriptors`,
        { file: configFile },
      );
    }
    for (const entry of exported) {
      const rule = validatePluginRule(entry, spec, configFile);
      const type = `${spec}:${rule.type}`;
      addRule(registry, qualifyRule(rule, type), configFile, rule, spec);
    }
  }
}

/**
 * Qualified plugin type ids whose unqualified name is `typeId`, for the hint on an unknown
 * bare type (`my-rule` → `./pack.js:my-rule`). Empty for a qualified `typeId`.
 */
export function qualifiedTypesNamed(registry: Registry, typeId: string): string[] {
  if (typeId.includes(":")) return [];
  const suffix = `:${typeId}`;
  return [...registry.types.keys()].filter((type) => type.endsWith(suffix));
}

/** Resolve a configured type id, following aliases (returns canonical id). */
export function resolveType(
  registry: Registry,
  typeId: string,
): { rule: RuleDescriptor<unknown>; canonical: string; viaAlias: boolean } | undefined {
  const direct = registry.types.get(typeId);
  if (direct) return { rule: direct, canonical: typeId, viaAlias: false };
  const canonical = registry.aliases.get(typeId);
  if (canonical) {
    const rule = registry.types.get(canonical);
    if (rule) return { rule, canonical, viaAlias: true };
  }
  return undefined;
}
