import { readFile } from "node:fs/promises";
import { discoverConfigFile } from "../../config/extends.js";
import { resolveConfigForCwd } from "../../engine/engine.js";
import { builtinRegistry, loadPlugins } from "../../rule/registry.js";
import { rejectEmptyConfigValue } from "../config-option.js";

export interface RulesCliOptions {
  format: "human" | "json";
  configFile?: string | undefined;
  checkDocs?: boolean | undefined;
}

/**
 * List built-in rule types and any rule types from configured plugins.
 * --check-docs enforces the doc-page contract in CI for built-in rules: every
 * built-in type ships a page whose frontmatter names it and which carries a
 * Remediation section — a rule cannot exist without agent-usable docs.
 */
export async function runRules(opts: RulesCliOptions): Promise<number> {
  rejectEmptyConfigValue(opts.configFile);
  const registry = builtinRegistry();
  const builtins = [...registry.types.values()];
  if (opts.configFile !== undefined || discoverConfigFile(process.cwd()) !== undefined) {
    const config = await resolveConfigForCwd({
      ...(opts.configFile !== undefined ? { configFile: opts.configFile } : {}),
    });
    await loadPlugins(registry, config.plugins);
  }
  const rows = [...registry.types.values()].map((r) => ({
    type: r.type,
    summary: r.meta.summary,
    defaultSeverity: r.meta.defaultSeverity,
  }));

  if (opts.format === "json") {
    process.stdout.write(JSON.stringify({ schemaVersion: 1, ruleTypes: rows }, null, 2) + "\n");
  } else {
    let typeWidth = 22;
    for (const r of rows) {
      if (r.type.length > typeWidth) typeWidth = r.type.length;
    }
    for (const r of rows) {
      process.stdout.write(
        `${r.type.padEnd(typeWidth)} ${r.defaultSeverity.padEnd(6)} ${r.summary}\n`,
      );
    }
  }

  if (!opts.checkDocs) return 0;

  let failed = false;
  for (const rule of builtins) {
    try {
      const doc = await readFile(rule.meta.docsFile, "utf8");
      const problems: string[] = [];
      if (!doc.includes(`ruleId: ${rule.type}`)) {
        problems.push(`frontmatter must carry "ruleId: ${rule.type}"`);
      }
      if (!/^## Remediation$/m.test(doc)) problems.push("missing '## Remediation' section");
      if (!/^## Options$/m.test(doc)) problems.push("missing '## Options' section");
      for (const p of problems) {
        failed = true;
        process.stderr.write(`docs check: ${rule.type}: ${p} (${rule.meta.docsFile})\n`);
      }
    } catch {
      failed = true;
      process.stderr.write(`docs check: ${rule.type}: doc page missing (${rule.meta.docsFile})\n`);
    }
  }
  return failed ? 1 : 0;
}
