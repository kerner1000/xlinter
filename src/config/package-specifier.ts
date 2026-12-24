import { pathToFileURL } from "node:url";
import { moduleResolve } from "import-meta-resolve";

/**
 * Export conditions for a package a config names. Deliberately fixed: a policy
 * file must not vary with the Node flags xlinter happens to run under, so
 * `--conditions` is not consulted. Publish variants as subpath exports and
 * select them explicitly.
 */
const PACKAGE_CONDITIONS = new Set(["node", "import"]);

/**
 * Resolve a package specifier from the config file that names it, not from
 * xlinter's install. Throws Node's resolution error when nothing matches.
 */
export function resolvePackageSpecifier(specifier: string, configFile: string): URL {
  return moduleResolve(specifier, pathToFileURL(configFile), PACKAGE_CONDITIONS);
}
