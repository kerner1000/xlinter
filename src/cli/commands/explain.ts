import { readFile } from "node:fs/promises";
import { markdownlintRuleDoc, markdownlintRuleList } from "../../adapters/markdownlint/rule-docs.js";
import { discoverConfigFile } from "../../config/extends.js";
import { XlinterConfigError, type ResolvedConfig } from "../../config/types.js";
import {
  builtinRegistry,
  loadPlugins,
  qualifiedTypesNamed,
  resolveType,
  type Registry,
} from "../../rule/registry.js";
import type { RuleDescriptor } from "../../rule/types.js";
import { resolveConfigForCwd } from "../../engine/engine.js";
import { rejectEmptyConfigValue } from "../config-option.js";

export interface ExplainCliOptions {
  format: "human" | "json";
  configFile?: string | undefined;
}

/**
 * A built-in's missing doc page is a packaging defect and stays an internal error. A plugin's
 * is for the plugin author to fix, so it is reported as a config error naming the rule and path.
 */
async function readDocs(
  registry: Registry,
  type: { canonical: string; rule: RuleDescriptor<unknown> },
): Promise<string> {
  const { docsFile } = type.rule.meta;
  if (!registry.origins.has(type.canonical)) return readFile(docsFile, "utf8");
  try {
    return await readFile(docsFile, "utf8");
  } catch (e) {
    throw XlinterConfigError.single(
      `cannot read docs for rule "${type.canonical}" (${docsFile}): ${(e as Error).message}`,
    );
  }
}

function formatPatterns(patterns: readonly string[] | undefined, empty: string): string {
  return patterns && patterns.length > 0
    ? `[${patterns.map((p) => JSON.stringify(p)).join(", ")}]`
    : empty;
}

export async function runExplain(positionals: string[], opts: ExplainCliOptions): Promise<number> {
  const id = positionals[0];
  if (!id) {
    throw XlinterConfigError.single("explain needs a rule type, instance id, adapter name, or adapter rule id");
  }
  const markdown = await explainMarkdown(id, opts.configFile);
  process.stdout.write(
    opts.format === "json" ? JSON.stringify({ schemaVersion: 1, id, markdown }, null, 2) + "\n" : markdown,
  );
  return 0;
}

async function explainMarkdown(id: string, configFile: string | undefined): Promise<string> {
  // The adapter owns its name and its "<name>/" prefix: configs and plugins cannot claim them,
  // so these need no config.
  const lowerId = id.toLowerCase();
  if (lowerId === "markdownlint") {
    const docs = new URL("../../../docs/adapters/markdownlint.md", import.meta.url);
    return readFile(docs, "utf8");
  }

  if (lowerId.startsWith("markdownlint/")) {
    const url = await markdownlintRuleDoc(id.slice("markdownlint/".length));
    if (url === undefined) {
      throw XlinterConfigError.single(
        `unknown markdownlint rule "${id}" — see the rule IDs and aliases at ${markdownlintRuleList()}`,
      );
    }
    return [
      `# ${id}`,
      "",
      "Adapter rule: produced by the markdownlint adapter (exact-pinned upstream).",
      `Upstream documentation: ${url}`,
      "",
      "Set severity in .xlinter.yaml under adapters.markdownlint.rules.",
      'Only a winning "off" disables the rule in the upstream config.',
      "",
    ].join("\n");
  }

  // Built-in types need no config, so a broken or missing config cannot hide their docs.
  const registry = builtinRegistry();
  const asBuiltin = resolveType(registry, id);
  if (asBuiltin) return readDocs(registry, asBuiltin);

  // Every id from here on reads the config that --config selects.
  rejectEmptyConfigValue(configFile);

  // Plugin types and instances come from a config. An instance id requires one, so its absence
  // is reported; any other id uses a config only when one is selected or discovered.
  const isInstanceId = id.includes("/") && !id.includes(":");
  const useConfig =
    isInstanceId || configFile !== undefined || discoverConfigFile(process.cwd()) !== undefined;
  const config: ResolvedConfig | undefined = useConfig
    ? await resolveConfigForCwd(configFile !== undefined ? { configFile } : {})
    : undefined;

  // Look up an instance before loading plugins, so a mistyped instance id runs no plugin code,
  // a broken plugin cannot hide a built-in instance, and an instance id containing ":" still
  // resolves when a config is selected or discovered.
  const instance = config?.rules.get(id);
  if (instance) {
    let type = resolveType(registry, instance.type);
    if (!type && config) {
      await loadPlugins(registry, config.plugins);
      type = resolveType(registry, instance.type);
    }
    // Read the docs before writing anything, so an unreadable page fails without partial output.
    const docs = type ? "---\n\n" + (await readDocs(registry, type)) : "";
    return [
      `# ${id}`,
      "",
      `type: ${instance.type}`,
      `defined in: ${instance.definedIn}`,
      `severity: ${instance.severity ?? type?.rule.meta.defaultSeverity ?? "(type default)"}`,
      `targets.include: ${formatPatterns(instance.include, "(all)")}`,
      `targets.exclude: ${formatPatterns(instance.exclude, "(none)")}`,
      `onEmpty: ${instance.onEmpty}`,
      `options: ${JSON.stringify(instance.params, null, 2)}`,
      "",
    ].join("\n") + docs;
  }

  if (isInstanceId) {
    throw XlinterConfigError.single(`no rule instance "${id}" in the resolved config`);
  }

  // A plugin type or alias can only be found by loading the plugins.
  if (config) await loadPlugins(registry, config.plugins);
  const asType = resolveType(registry, id);
  if (asType) return readDocs(registry, asType);

  const candidates = qualifiedTypesNamed(registry, id);
  const hint =
    candidates.length > 0
      ? `did you mean ${candidates.map((c) => `"${c}"`).join(" or ")}?`
      : "try `xlinter rules`";
  throw XlinterConfigError.single(`unknown rule "${id}" — ${hint}`);
}
