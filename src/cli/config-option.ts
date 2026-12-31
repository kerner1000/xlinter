import { XlinterConfigError } from "../config/types.js";

export const EMPTY_CONFIG_VALUE = "--config value is empty — pass a config file path or omit --config";

/**
 * `--config ""` and `--config=` select no file, which is a usage error and not a missing project
 * config. Each command calls this where it would read the config, so a command line that never
 * reads it, or that fails earlier for another reason, keeps its result.
 */
export function rejectEmptyConfigValue(configFile: string | undefined): void {
  if (configFile === "") throw XlinterConfigError.single(EMPTY_CONFIG_VALUE);
}
