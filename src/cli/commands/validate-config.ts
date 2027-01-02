import path from "node:path";
import { loadConfig, discoverConfigFile } from "../../config/extends.js";
import { XlinterConfigError } from "../../config/types.js";
import { aliasNote, engineVersion, resolveInstances } from "../../engine/engine.js";
import { rejectEmptyConfigValue } from "../config-option.js";

export interface ValidateConfigCliOptions {
  format: "human" | "json";
  configFile?: string | undefined;
}

export async function runValidateConfig(
  positionals: string[],
  opts: ValidateConfigCliOptions,
): Promise<number> {
  if (positionals[0] === "") {
    throw XlinterConfigError.single(
      "validate-config file argument is empty — pass a config file path or omit it",
    );
  }
  // A positional file is used instead of --config, whose value is then never read.
  if (positionals[0] === undefined) rejectEmptyConfigValue(opts.configFile);
  const file =
    positionals[0] ?? opts.configFile ?? discoverConfigFile(process.cwd());
  if (!file) {
    throw XlinterConfigError.single("no config file found or given");
  }
  const resolved = await loadConfig(path.resolve(file), engineVersion());
  // The same type and option checks lint runs, for every enabled instance.
  const instances = await resolveInstances(resolved, [...resolved.rules.values()]);
  const notes = [
    ...resolved.notes,
    ...instances.filter((i) => i.viaAlias).map(aliasNote),
  ];
  if (opts.format === "json") {
    process.stdout.write(
      JSON.stringify(
        {
          schemaVersion: 1,
          valid: true,
          file: resolved.file,
          instances: [...resolved.rules.keys()],
          ...(notes.length > 0 ? { notes } : {}),
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write(
      `ok: ${resolved.file} (${resolved.rules.size} rule instance(s))\n`,
    );
    for (const note of notes) process.stdout.write(`NOTE: ${note.message}\n`);
  }
  return 0;
}
