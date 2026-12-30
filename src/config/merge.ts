import path from "node:path";
import type { MarkdownlintRuleLookup } from "../adapters/markdownlint/rule-catalog.js";
import type { Severity } from "../rule/types.js";
import { validatePatterns, validateScope } from "./patterns.js";
import type {
  RawConfig,
  ResolvedConfig,
  ResolvedMarkdownlintAdapterConfig,
  ResolvedRuleEntry,
} from "./types.js";
import { XlinterConfigError } from "./types.js";

/**
 * Merge semantics (ESLint-classic, precisely pinned):
 * - Layers arrive parents-first (DFS left-to-right); each later layer overrides.
 * - Scalars (discovery, engine, markdownlint config/severity/onUnavailable): the
 *   last layer that sets one wins; a layer that omits it keeps the inherited value.
 * - Defaults apply once, after merging: discovery `auto`, adapter severity and
 *   onUnavailable `error`, and the root `.` when no layer adds a root.
 * - ignore / roots: concatenate, keeping the first occurrence. Root identity
 *   is the lexical path resolved from the entry config directory. Aliases that
 *   need the file system, such as symlinks, are dropped in `resolveTargets`.
 * - plugins: keep declarations in layer order for module loading.
 * - exemptions: concatenate in layer order for the lint audit.
 * - rules: keyed by FULL instance id. A bare name is qualified with the defining
 *   file's namespace; a name containing "/" references (overrides) an existing
 *   instance. Per entry: severity/targets/onEmpty replace per-field; params
 *   replace WHOLE when the child supplies any param key (no deep merge);
 *   `type` is immutable across layers; "off" disables (a later layer may
 *   re-enable by restating the entry).
 */
export function mergeConfigs(
  layers: readonly RawConfig[],
  lookup: MarkdownlintRuleLookup | undefined,
): ResolvedConfig {
  const last = layers[layers.length - 1];
  if (!last) throw XlinterConfigError.single("no configuration layers to merge");

  const rules = new Map<string, ResolvedRuleEntry>();
  const unmatchedOff = new Map<string, string>();
  const ignore: string[] = [];
  const plugins: ResolvedConfig["plugins"] = [];
  const roots: { path: string; kind: string }[] = [];
  const rootBase = path.dirname(last.file);
  const seenRootPaths = new Set<string>();
  const exemptions: ResolvedConfig["exemptions"] = [];
  let discovery: ResolvedConfig["discovery"] = "auto";
  let discoveryDefinedIn: string | undefined;
  let engine: string | undefined;
  let markdownlint: Omit<ResolvedMarkdownlintAdapterConfig, "rules"> | undefined;

  for (const layer of layers) {
    validatePatterns(layer.ignore, layer.file, "ignore");
    if (layer.discovery !== undefined) {
      discovery = layer.discovery;
      discoveryDefinedIn = layer.file;
    }
    if (layer.engine !== undefined) engine = layer.engine;
    for (const p of layer.ignore) if (!ignore.includes(p)) ignore.push(p);
    for (const specifier of layer.plugins) {
      plugins.push({ specifier, definedIn: layer.file });
    }
    for (const r of layer.roots ?? []) {
      const rootPath = path.resolve(rootBase, r.path);
      if (seenRootPaths.has(rootPath)) continue;
      seenRootPaths.add(rootPath);
      roots.push(r);
    }
    exemptions.push(...layer.exemptions);

    if (layer.adapters.markdownlint) {
      const a = layer.adapters.markdownlint;
      const config = a.config === undefined
        ? markdownlint?.config
        : { value: a.config, definedIn: layer.file };
      markdownlint = {
        severity: a.severity ?? markdownlint?.severity ?? "error",
        onUnavailable: a.onUnavailable ?? markdownlint?.onUnavailable ?? "error",
        ...(config !== undefined ? { config } : {}),
      };
    }

    for (const [name, entry] of Object.entries(layer.rules)) {
      const id = name.includes("/") ? name : `${layer.namespace}/${name}`;
      const existing = rules.get(id);

      // Check each declaration while its file, original name and inherited type
      // are known, before a later layer can replace or disable it.
      if (entry !== "off") {
        validateScope(entry.targets, layer.file, `rules.${name}.targets`);
        if ((entry.type ?? existing?.type) === "index-completeness") {
          validateScope(entry.params["scope"], layer.file, `rules.${name}.scope`);
        }
      } else {
        if (existing) existing.enabled = false;
        else {
          unmatchedOff.set(id, layer.file);
          rules.set(id, {
            id,
            type: "",
            enabled: false,
            onEmpty: "na",
            params: {},
            definedIn: layer.file,
          });
        }
        continue;
      }

      if (!existing || existing.type === "") {
        if (entry.type === undefined && !existing) {
          throw XlinterConfigError.single(
            `rule instance "${id}" has no "type" and no earlier layer defines it`,
            { file: layer.file, path: `rules.${name}` },
          );
        }
        if (entry.type !== undefined) unmatchedOff.delete(id);
        rules.set(id, {
          id,
          type: entry.type ?? existing?.type ?? "",
          enabled: true,
          onEmpty: entry.onEmpty ?? "na",
          params: entry.params,
          definedIn: layer.file,
          ...(entry.severity !== undefined ? { severity: entry.severity } : {}),
          ...(entry.targets?.include !== undefined ? { include: entry.targets.include } : {}),
          ...(entry.targets?.exclude !== undefined ? { exclude: entry.targets.exclude } : {}),
        });
        continue;
      }

      if (entry.type !== undefined && entry.type !== existing.type) {
        throw new XlinterConfigError([
          {
            message:
              `rule instance "${id}" changes type from "${existing.type}" (${existing.definedIn}) ` +
              `to "${entry.type}" — type is immutable across config layers; use a new instance name`,
            file: layer.file,
            path: `rules.${name}`,
          },
        ]);
      }

      existing.enabled = true;
      existing.definedIn = layer.file;
      if (entry.severity !== undefined) existing.severity = entry.severity;
      if (entry.targets?.include !== undefined) existing.include = entry.targets.include;
      if (entry.targets?.exclude !== undefined) existing.exclude = entry.targets.exclude;
      if (entry.onEmpty !== undefined) existing.onEmpty = entry.onEmpty;
      if (Object.keys(entry.params).length > 0) existing.params = entry.params;
    }
  }

  for (const [id, entry] of rules) {
    if (entry.enabled && entry.type === "") {
      throw XlinterConfigError.single(
        `rule instance "${id}" was re-enabled but no layer ever declared its type`,
        { file: entry.definedIn },
      );
    }
    if (!entry.enabled) rules.delete(id);
  }
  if (roots.length === 0) roots.push({ path: ".", kind: "repo" });

  return {
    namespace: last.namespace,
    roots,
    discovery,
    ...(discoveryDefinedIn !== undefined ? { discoveryDefinedIn } : {}),
    ignore,
    rules,
    notes: [...unmatchedOff].map(([ruleId, file]) => ({
      ruleId,
      message: `unmatched "off" for rule instance "${ruleId}" in ${file}. Check the instance ID or preset.`,
    })),
    exemptions,
    adapters: markdownlint
      ? { markdownlint: { ...markdownlint, rules: mergeMarkdownlintRules(layers, lookup) } }
      : {},
    plugins,
    file: last.file,
    ...(engine !== undefined ? { engine } : {}),
  };
}

/**
 * The first spelling of a rule in each layer replaces the inherited winner.
 * Unknown names keep their case-insensitive spelling identity.
 */
function mergeMarkdownlintRules(
  layers: readonly RawConfig[],
  lookup: MarkdownlintRuleLookup | undefined,
): Record<string, Severity | "off"> {
  const winners = new Map<string, [string, Severity | "off"]>();
  for (const layer of layers) {
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(layer.adapters.markdownlint?.rules ?? {})) {
      const id = lookup?.(key)?.names[0] ?? key.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      winners.set(id, [key, value]);
    }
  }
  return Object.fromEntries(winners.values());
}
