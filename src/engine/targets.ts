import { execFile, type ExecFileException } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readdir, realpath, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import ignoreFactory from "ignore";
import type { ResolvedConfig } from "../config/types.js";
import { XlinterConfigError } from "../config/types.js";
import type { Target, TargetRoot } from "../rule/types.js";
import { compareStrings } from "./compare-strings.js";
import { normalizeRootPath } from "./root-path.js";

const execFileAsync = promisify(execFile);

/**
 * Resolve every root's file targets. Discovery is `tracked` (git ls-files) or
 * a gitignore-aware `walk`; `auto` picks tracked for roots inside a Git work tree.
 * Nested checkouts are pruned, symlinked directories are never followed, and
 * targets are deduplicated by realpath across roots (symlink-published trees
 * must be linted once).
 *
 * Roots are deduplicated by realpath too, keeping the first declaration, because a
 * second root for the same directory would own no targets and read as an empty scope.
 * `rootPaths` maps every configured root's absolute lexical path to its normalized
 * spelling, or for a dropped alias to the spelling of the root that was kept.
 */
export async function resolveTargets(config: ResolvedConfig): Promise<{
  roots: TargetRoot[];
  targets: Target[];
  rootPaths: Map<string, string>;
}> {
  const baseDir = path.dirname(config.file);
  const roots: TargetRoot[] = [];
  const targets: Target[] = [];
  const rootPaths = new Map<string, string>();
  const nameByRealRoot = new Map<string, string>();
  const seen = new Set<string>();
  const ig = ignoreFactory().add(config.ignore);

  for (const rootSpec of config.roots) {
    const absPath = path.resolve(baseDir, rootSpec.path);
    if (!existsSync(absPath)) {
      throw XlinterConfigError.single(`root does not exist: ${rootSpec.path} (${absPath})`, {
        file: config.file,
      });
    }
    const realRoot = await realpath(absPath).catch(() => absPath);
    const keptName = nameByRealRoot.get(realRoot);
    if (keptName !== undefined) {
      rootPaths.set(absPath, keptName);
      continue;
    }
    const name = normalizeRootPath(rootSpec.path);
    nameByRealRoot.set(realRoot, name);
    rootPaths.set(absPath, name);

    const isGit =
      existsSync(path.join(absPath, ".git")) ||
      (config.discovery !== "walk" &&
        (await isInsideGitWorkTree(absPath, config)));
    const root: TargetRoot = {
      absPath,
      kind: rootSpec.kind,
      ...(isGit ? { git: { present: true as const } } : {}),
    };
    roots.push(root);

    const mode =
      config.discovery === "auto" ? (isGit ? "tracked" : "walk") : config.discovery;
    if (mode === "tracked" && !isGit) {
      throw XlinterConfigError.single(
        `discovery "tracked" requires a git repository, but ${absPath} is not one`,
        { file: config.discoveryDefinedIn ?? config.file },
      );
    }
    const relPaths = mode === "tracked" ? await gitLsFiles(absPath, config) : await walk(absPath);

    for (const rel of relPaths) {
      if (ig.ignores(rel)) continue;
      const abs = path.join(absPath, rel);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue; // e.g. tracked but deleted from the working tree
      }
      if (st.isDirectory()) continue;
      const nodeType = st.isSymbolicLink() ? ("symlink" as const) : ("file" as const);
      let real: string;
      try {
        real = await realpath(abs);
      } catch {
        real = abs; // broken symlink: keep, dedup by lexical path
      }
      if (seen.has(real)) continue;
      seen.add(real);
      targets.push({ absPath: abs, relPath: rel, root, nodeType });
    }
  }
  targets.sort((a, b) => compareStrings(a.relPath, b.relPath));
  return { roots, targets, rootPaths };
}

const GIT_REPO_ENV_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
]);

/** Environment for `git -C <rootAbs>` with caller repo-routing overrides stripped. */
function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_REPO_ENV_VARS.has(name.toUpperCase())) {
      env[name] = value;
    }
  }
  return extra ? { ...env, ...extra } : env;
}

/** A git executable that cannot be started is a condition of the environment, not a crash. */
function gitFailure(error: unknown, rootAbs: string, config: ResolvedConfig): unknown {
  const err = error as NodeJS.ErrnoException;
  if (!err.syscall?.startsWith("spawn")) return error;
  return XlinterConfigError.single(
    `discovery "${config.discovery}" requires git for ${rootAbs}, but git could not be started: ${err.message}`,
    { file: config.discoveryDefinedIn ?? config.file },
  );
}

async function isInsideGitWorkTree(rootAbs: string, config: ResolvedConfig): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", rootAbs, "rev-parse", "--is-inside-work-tree"],
      { env: gitEnv({ LC_ALL: "C" }) },
    );
    return stdout.trim() === "true";
  } catch (error) {
    const err = error as ExecFileException & { stderr?: string };
    if (config.discovery === "auto" && err.code === "ENOENT") return false;
    if (err.code === 128 && /not a git repository \(or any /i.test(String(err.stderr ?? ""))) {
      return false;
    }
    throw gitFailure(error, rootAbs, config);
  }
}

async function gitLsFiles(rootAbs: string, config: ResolvedConfig): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", rootAbs, "ls-files", "-z"],
      { env: gitEnv(), maxBuffer: 64 * 1024 * 1024 },
    );
    return stdout.split("\0").filter((s) => s.length > 0);
  } catch (error) {
    throw gitFailure(error, rootAbs, config);
  }
}

async function walk(rootAbs: string): Promise<string[]> {
  const out: string[] = [];
  const gitignore = ignoreFactory();
  try {
    gitignore.add(await readFile(path.join(rootAbs, ".gitignore"), "utf8"));
  } catch {
    // no .gitignore — fine
  }
  async function recurse(dirAbs: string, dirRel: string): Promise<void> {
    const entries = await readdir(dirAbs, { withFileTypes: true });
    for (const entry of entries) {
      const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) {
        if (gitignore.ignores(`${rel}/`)) continue;
        // Prune nested checkouts: any non-root directory carrying its own .git.
        if (existsSync(path.join(dirAbs, entry.name, ".git"))) continue;
        await recurse(path.join(dirAbs, entry.name), rel);
      } else {
        if (gitignore.ignores(rel)) continue;
        out.push(rel);
      }
    }
  }
  await recurse(rootAbs, "");
  return out;
}

/** Instance-scope matcher over relPaths, gitignore-pattern semantics. */
export function scopeMatcher(
  include: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): (relPath: string) => boolean {
  const inc = include && include.length > 0 ? ignoreFactory().add([...include]) : undefined;
  const exc = exclude && exclude.length > 0 ? ignoreFactory().add([...exclude]) : undefined;
  return (relPath: string) => {
    if (inc && !inc.ignores(relPath)) return false;
    if (exc && exc.ignores(relPath)) return false;
    return true;
  };
}
