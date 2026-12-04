import path from "node:path";
import { pathToFileURL } from "node:url";
import type { RuleDescriptor } from "./types.js";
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

export interface Registry {
  /** type id (canonical) → descriptor */
  types: Map<string, RuleDescriptor<unknown>>;
  /** alias → canonical type id */
  aliases: Map<string, string>;
}

export function builtinRegistry(): Registry {
  const registry: Registry = { types: new Map(), aliases: new Map() };
  for (const rule of builtinRules) addRule(registry, rule as RuleDescriptor<unknown>);
  return registry;
}

function addRule(registry: Registry, rule: RuleDescriptor<unknown>): void {
  if (registry.types.has(rule.type)) {
    throw XlinterConfigError.single(`duplicate rule type "${rule.type}"`);
  }
  registry.types.set(rule.type, rule);
  for (const alias of rule.meta.aliases ?? []) registry.aliases.set(alias, rule.type);
}

/**
 * Load plugin rule packs. A plugin is an ESM module (local path relative to its
 * declaring config, or a package specifier) whose default export or `rules` export
 * is an array of RuleDescriptors. Plugin type ids are qualified with the
 * specifier (`<spec>:<type>`) so collisions with builtins are impossible.
 */
export async function loadPlugins(
  registry: Registry,
  plugins: readonly ResolvedPlugin[],
): Promise<void> {
  const modulesBySpecifier = new Map<string, Set<Record<string, unknown>>>();
  const originsByType = new Map<string, string>();
  for (const { specifier: spec, definedIn: configFile } of plugins) {
    const isLocal = spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec);
    const importTarget = isLocal
      ? pathToFileURL(path.resolve(path.dirname(configFile), spec)).href
      : spec;
    let mod: Record<string, unknown>;
    try {
      mod = (await import(importTarget)) as Record<string, unknown>;
    } catch (e) {
      throw XlinterConfigError.single(
        `cannot load plugin "${spec}": ${(e as Error).message}`,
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
    for (const rule of exported as RuleDescriptor<unknown>[]) {
      if (!rule?.type || typeof rule.check !== "function" || !rule.meta) {
        throw XlinterConfigError.single(
          `plugin "${spec}" exported something that is not a rule descriptor — use defineRule()`,
          { file: configFile },
        );
      }
      const type = `${spec}:${rule.type}`;
      const previousConfig = originsByType.get(type);
      if (previousConfig !== undefined) {
        throw XlinterConfigError.single(
          `duplicate rule type "${type}" (first registered by ${previousConfig})`,
          { file: configFile },
        );
      }
      addRule(registry, { ...rule, type });
      originsByType.set(type, configFile);
    }
  }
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
