import path from "node:path";
import type { Severity } from "../rule/types.js";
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
export function mergeConfigs(layers: readonly RawConfig[]): ResolvedConfig {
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
  let markdownlint: ResolvedMarkdownlintAdapterConfig | undefined;

  for (const layer of layers) {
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
        rules: mergeMarkdownlintRules(markdownlint?.rules, a.rules),
        onUnavailable: a.onUnavailable ?? markdownlint?.onUnavailable ?? "error",
        ...(config !== undefined ? { config } : {}),
      };
    }

    for (const [name, entry] of Object.entries(layer.rules)) {
      const id = name.includes("/") ? name : `${layer.namespace}/${name}`;
      const existing = rules.get(id);

      if (entry === "off") {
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
    adapters: markdownlint ? { markdownlint } : {},
    plugins,
    file: last.file,
    ...(engine !== undefined ? { engine } : {}),
  };
}

/**
 * Merge `adapters.markdownlint.rules` case-insensitively across layers.
 * Within a single layer the first configured key wins; across layers a later
 * layer replaces any earlier key with the same lowercased spelling.
 */
function mergeMarkdownlintRules(
  base: Record<string, Severity | "off"> | undefined,
  override: Record<string, Severity | "off"> | undefined,
): Record<string, Severity | "off"> {
  const byLower = new Map<string, [string, Severity | "off"]>();
  for (const [key, value] of Object.entries(base ?? {})) {
    const lower = key.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, [key, value]);
  }
  const seenInOverride = new Set<string>();
  for (const [key, value] of Object.entries(override ?? {})) {
    const lower = key.toLowerCase();
    if (seenInOverride.has(lower)) continue;
    seenInOverride.add(lower);
    byLower.set(lower, [key, value]);
  }
  return Object.fromEntries(byLower.values());
}
