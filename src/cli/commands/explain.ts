import { readFile } from "node:fs/promises";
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

export async function runExplain(positionals: string[], opts: ExplainCliOptions): Promise<number> {
  const id = positionals[0];
  if (!id) throw XlinterConfigError.single("explain needs a rule type, instance id, or adapter rule id");

  const registry = builtinRegistry();

  if (id.toLowerCase().startsWith("markdownlint/")) {
    const upstream = id.slice("markdownlint/".length).toLowerCase();
    process.stdout.write(
      [
        `# ${id}`,
        "",
        "Adapter rule: produced by the markdownlint adapter (exact-pinned upstream).",
        `Upstream documentation: https://github.com/DavidAnson/markdownlint/blob/main/doc/${upstream}.md`,
        "",
        "Severity is controlled in .xlinter.yaml under adapters.markdownlint.rules;",
        '"off" entries are pushed into the passthrough config so disabled rules are never computed.',
        "",
      ].join("\n"),
    );
    return 0;
  }

  // Built-in types need no config, so a broken or missing config cannot hide their docs.
  const asBuiltin = resolveType(registry, id);
  if (asBuiltin) {
    process.stdout.write(await readDocs(registry, asBuiltin));
    return 0;
  }

  // Plugin types and instances come from a config. An instance id requires one, so its absence
  // is reported; any other id uses a config only when one is selected or discovered.
  const isInstanceId = id.includes("/") && !id.includes(":");
  let config: ResolvedConfig | undefined;
  const useConfig =
    isInstanceId || opts.configFile !== undefined || discoverConfigFile(process.cwd()) !== undefined;
  if (useConfig) {
    config = await resolveConfigForCwd({
      ...(opts.configFile !== undefined ? { configFile: opts.configFile } : {}),
    });
    await loadPlugins(registry, config.plugins);
  }

  const asType = resolveType(registry, id);
  if (asType) {
    process.stdout.write(await readDocs(registry, asType));
    return 0;
  }

  const instance = config?.rules.get(id);
  if (instance) {
    const type = resolveType(registry, instance.type);
    process.stdout.write(
      [
        `# ${id}`,
        "",
        `type: ${instance.type}`,
        `defined in: ${instance.definedIn}`,
        `severity: ${instance.severity ?? type?.rule.meta.defaultSeverity ?? "(type default)"}`,
        `options: ${JSON.stringify(instance.params, null, 2)}`,
        "",
      ].join("\n"),
    );
    if (type) {
      process.stdout.write("---\n\n" + (await readDocs(registry, type)));
    }
    return 0;
  }

  if (isInstanceId) {
    throw XlinterConfigError.single(`no rule instance "${id}" in the resolved config`);
  }

  const candidates = qualifiedTypesNamed(registry, id);
  const hint =
    candidates.length > 0
      ? `did you mean ${candidates.map((c) => `"${c}"`).join(" or ")}?`
      : "try `xlinter rules`";
  throw XlinterConfigError.single(`unknown rule "${id}" — ${hint}`);
}
