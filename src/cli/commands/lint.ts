import { assertPathsExist, lintProject, resolveConfigForCwd } from "../../engine/engine.js";
import { compareStrings } from "../../engine/compare-strings.js";
import { joinRootPath, shouldEmitRoot } from "../../engine/root-path.js";
import { resolveTargets } from "../../engine/targets.js";
import { rejectEmptyConfigValue } from "../config-option.js";
import { formatHuman } from "../formats/human.js";
import { formatJson } from "../formats/json.js";

export interface LintCliOptions {
  format: "human" | "json";
  configFile?: string | undefined;
  failOn: "error" | "warn";
  rulesFilter?: string[] | undefined;
  listTargets?: boolean | undefined;
}

export async function runLint(paths: string[], opts: LintCliOptions): Promise<number> {
  if (opts.configFile === "") {
    // Both branches below check the paths ahead of the config, so a missing path is still
    // reported first.
    await assertPathsExist(paths, process.cwd());
    rejectEmptyConfigValue(opts.configFile);
  }
  if (opts.listTargets) {
    await assertPathsExist(paths, process.cwd());
    const config = await resolveConfigForCwd({
      ...(opts.configFile !== undefined ? { configFile: opts.configFile } : {}),
    });
    const { targets, rootPaths } = await resolveTargets(config);
    const emitRoot = shouldEmitRoot(rootPaths.values());
    const lines = targets
      .map((t) =>
        emitRoot ? joinRootPath(rootPaths.get(t.root.absPath), t.relPath) : t.relPath,
      )
      .sort(compareStrings);
    if (opts.format === "json") {
      process.stdout.write(JSON.stringify({ schemaVersion: 1, targets: lines }, null, 2) + "\n");
    } else {
      for (const line of lines) process.stdout.write(`${line}\n`);
    }
    return 0;
  }
  const result = await lintProject({
    ...(opts.configFile !== undefined ? { configFile: opts.configFile } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(opts.rulesFilter !== undefined ? { rulesFilter: opts.rulesFilter } : {}),
    failOn: opts.failOn,
  });
  const output = opts.format === "json" ? formatJson(result) : formatHuman(result);
  process.stdout.write(output + "\n");
  return result.failed ? 1 : 0;
}
