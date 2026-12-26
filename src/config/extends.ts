import { readFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { loadMarkdownlintRules } from "../adapters/markdownlint/rule-catalog.js";
import { validateRawConfig } from "./schema.js";
import { parseEngineRange, satisfies, satisfiesClauses } from "./engine-range.js";
import { mergeConfigs } from "./merge.js";
import { resolvePackageSpecifier } from "./package-specifier.js";
import { XlinterConfigError, type RawConfig, type ResolvedConfig } from "./types.js";

export { satisfies };

export const CONFIG_FILENAMES = [".xlinter.yaml", ".xlinter.yml"];

/** Walk up from `startDir` to the nearest config file (stops at a git root or fs root). */
export function discoverConfigFile(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    for (const name of CONFIG_FILENAMES) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const atGitRoot = existsSync(path.join(dir, ".git"));
    const parent = path.dirname(dir);
    if (atGitRoot || parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Load a config file, resolve its extends chain (DFS, left-to-right,
 * child-last so the child wins in the merge), detect cycles by realpath,
 * merge, and gate on the engine version range.
 */
export async function loadConfig(
  entryFile: string,
  engineVersion: string,
): Promise<ResolvedConfig> {
  const layers: RawConfig[] = [];
  const visited = new Set<string>();
  await loadLayer(path.resolve(entryFile), [], visited, layers);
  const hasOverrides = layers.some((l) => Object.keys(l.adapters.markdownlint?.rules ?? {}).length > 0);
  const lookup = hasOverrides
    ? await loadMarkdownlintRules().catch((e: unknown) => e instanceof Error ? e : new Error(String(e)))
    : undefined;
  const resolved = mergeConfigs(layers, lookup instanceof Error ? undefined : lookup);
  // An unavailable dependency belongs to the adapter's onUnavailable policy at lint time.
  if (lookup instanceof Error && resolved.adapters.markdownlint) {
    resolved.adapters.markdownlint.catalogError = lookup;
  }
  if (resolved.engine !== undefined) {
    const parsed = parseEngineRange(resolved.engine);
    if (!parsed.ok) {
      throw XlinterConfigError.single(parsed.error, { file: resolved.file, path: "engine" });
    }
    if (!satisfiesClauses(engineVersion, parsed.clauses)) {
      throw XlinterConfigError.single(
        `config requires engine "${resolved.engine}" but this xlinter is ${engineVersion}`,
        { file: resolved.file },
      );
    }
  }
  return resolved;
}

async function loadLayer(
  file: string,
  stack: string[],
  visited: Set<string>,
  out: RawConfig[],
): Promise<void> {
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    throw XlinterConfigError.single(`config file not found: ${file}`);
  }
  if (stack.includes(real)) {
    throw XlinterConfigError.single(
      `extends cycle: ${[...stack, real].map((p) => path.basename(p)).join(" -> ")}`,
      { file: real },
    );
  }
  if (visited.has(real)) return; // diamond: merge once
  visited.add(real);

  let content: string;
  try {
    content = await readFile(real, "utf8");
  } catch (e) {
    throw XlinterConfigError.single(
      `cannot read config file ${real}: ${(e as Error).message}`,
    );
  }
  let data: unknown;
  try {
    data = parseYaml(content);
  } catch (e) {
    throw XlinterConfigError.single(`invalid YAML in ${real}: ${(e as Error).message}`, {
      file: real,
    });
  }
  const raw = validateRawConfig(data, real);

  for (const spec of raw.extends) {
    const resolvedSpec = await resolveExtend(spec, real);
    await loadLayer(resolvedSpec, [...stack, real], visited, out);
  }
  out.push(raw);
}

/**
 * Resolve one extends entry. `./` and `../` are relative to the extending file.
 * A bare name resolves an npm preset package's exported `./xlinter.yaml`,
 * looked up from the extending file's location (not from xlinter's install);
 * `@acme/preset/strict` resolves the package's `./strict/xlinter.yaml`.
 * URLs are rejected (reserved for a future version).
 */
async function resolveExtend(spec: string, fromFile: string): Promise<string> {
  if (/^[a-z]+:\/\//i.test(spec)) {
    throw XlinterConfigError.single(
      `URL extends is not supported in this xlinter version: "${spec}"`,
      { file: fromFile },
    );
  }
  if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) {
    return path.resolve(path.dirname(fromFile), spec);
  }
  try {
    return fileURLToPath(resolvePackageSpecifier(`${spec}/xlinter.yaml`, fromFile));
  } catch (e) {
    throw XlinterConfigError.single(
      `cannot resolve extends "${spec}" — a preset package must export "./xlinter.yaml" (${(e as Error).message})`,
      { file: fromFile },
    );
  }
}
