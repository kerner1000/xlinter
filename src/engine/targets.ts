import { execFile, type ExecFileException } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readdir, realpath, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import ignoreFactory, { type Ignore } from "ignore";
import type { ResolvedConfig } from "../config/types.js";
import { XlinterConfigError } from "../config/types.js";
import { describeReadError } from "../rule/parse-error.js";
import type { Target, TargetRoot } from "../rule/types.js";
import { compareStrings } from "./compare-strings.js";
import { normalizeRootPath } from "./root-path.js";

const execFileAsync = promisify(execFile);

/**
 * Resolve every root's file targets. Discovery is `tracked` (git ls-files) or
 * a gitignore-aware `walk`; `auto` picks tracked for roots inside a Git work tree.
 * Nested checkouts are pruned, symlinked directories are never followed, and
 * the first root to discover a realpath owns it. Within that root, each
 * distinct name for a regular file is a target, including symlinks.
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
  const ownerByRealPath = new Map<string, TargetRoot>();
  const ig = ignoreFactory().add(config.ignore);

  for (const rootSpec of config.roots) {
    const absPath = path.resolve(baseDir, rootSpec.path);
    const rootStat = await stat(absPath).catch((error: unknown) => {
      // Node rejects NUL before the filesystem can return an errno.
      if (isMissing(error) || absPath.includes("\0")) return undefined;
      throw accessFailure(error, absPath, config.file);
    });
    if (!rootStat) {
      throw XlinterConfigError.single(`root does not exist: ${rootSpec.path} (${absPath})`, {
        file: config.file,
      });
    }
    if (!rootStat.isDirectory()) {
      throw XlinterConfigError.single(`root is not a directory: ${rootSpec.path} (${absPath})`, {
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
    const relPaths = mode === "tracked"
      ? await gitLsFiles(absPath, config)
      : await walk(absPath, ig, config.discoveryDefinedIn ?? config.file);

    // Git can list one path per index stage during a merge conflict.
    const names = mode === "tracked" ? new Set(relPaths) : relPaths;
    for (const rel of names) {
      if (ig.ignores(rel)) continue;
      const abs = path.join(absPath, rel);
      let st;
      try {
        st = await lstat(abs);
      } catch (error) {
        if (isMissing(error)) continue; // tracked but deleted from the working tree
        throw accessFailure(error, abs, config.file);
      }
      if (st.isDirectory()) continue;
      const nodeType = st.isSymbolicLink() ? ("symlink" as const) : ("file" as const);
      let real: string;
      try {
        real = await realpath(abs);
      } catch {
        real = abs; // broken symlink: keep, dedup by lexical path
      }
      const owner = ownerByRealPath.get(real);
      if (owner === undefined) {
        ownerByRealPath.set(real, root);
      } else {
        if (owner !== root) continue;
        // Keep additional file names, but still list links to one directory only once.
        const referent = st.isSymbolicLink() ? await stat(abs).catch(() => undefined) : st;
        if (!referent?.isFile()) continue;
      }
      targets.push({ absPath: abs, relPath: rel, root, nodeType });
    }
  }
  targets.sort((a, b) => compareStrings(a.relPath, b.relPath));
  return { roots, targets, rootPaths };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function accessFailure(error: unknown, abs: string, file: string): unknown {
  if (!(error instanceof Error)) return error;
  const err: NodeJS.ErrnoException = error;
  // Missing paths were handled by the caller. A failed lookup (e.g. a symlink loop
  // in a parent directory) cannot establish that a tracked file was deleted.
  const lookup = err.syscall === "stat" || err.syscall === "lstat";
  if (!lookup && err.code !== "EACCES" && err.code !== "EPERM") return error;
  return XlinterConfigError.single(`cannot access ${abs} during discovery: ${describeReadError(err)}`, { file });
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

function gitFailure(
  error: unknown, command: "rev-parse" | "ls-files", rootAbs: string, config: ResolvedConfig,
): unknown {
  if (!(error instanceof Error)) return error;
  const err: ExecFileException = error;
  const file = config.discoveryDefinedIn ?? config.file;
  if (err.syscall?.startsWith("spawn")) {
    return XlinterConfigError.single(
      `discovery "${config.discovery}" requires git for ${rootAbs}, but git could not be started: ${err.message}`,
      { file },
    );
  }
  if (err.cmd && (typeof err.code === "number" || err.signal)) {
    const cause = err.stderr?.trim() || err.signal || `exit ${err.code}`;
    return XlinterConfigError.single(`git ${command} failed for ${rootAbs}: ${cause}`, { file });
  }
  return error;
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
    if (!(error instanceof Error)) throw error;
    const err: ExecFileException = error;
    if (config.discovery === "auto" && err.code === "ENOENT" && err.syscall?.startsWith("spawn")) return false;
    if (err.code === 128 && /^fatal: not a git repository \(or any /im.test(err.stderr ?? "")) {
      return false;
    }
    throw gitFailure(error, "rev-parse", rootAbs, config);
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
    throw gitFailure(error, "ls-files", rootAbs, config);
  }
}

async function walk(rootAbs: string, ignored: Ignore, file: string): Promise<string[]> {
  const out: string[] = [];
  async function recurse(dirAbs: string, dirRel: string, inherited: Ignore): Promise<void> {
    const entries = await readdir(dirAbs, { withFileTypes: true }).catch((error: unknown) => {
      throw accessFailure(error, dirAbs, file);
    });
    const gitignore = entries.some((entry) => entry.name === ".gitignore" && entry.isFile())
      ? await withGitignore(inherited, dirAbs, dirRel)
      : inherited;
    for (const entry of entries) {
      const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) {
        if (ignored.ignores(`${rel}/`) || gitignore.ignores(`${rel}/`)) continue;
        // Prune nested checkouts: any non-root directory carrying its own .git.
        if (existsSync(path.join(dirAbs, entry.name, ".git"))) continue;
        await recurse(path.join(dirAbs, entry.name), rel, gitignore);
      } else {
        if (gitignore.ignores(rel)) continue;
        out.push(rel);
      }
    }
  }
  await recurse(rootAbs, "", ignoreFactory({ ignorecase: false }));
  return out;
}

/**
 * Matcher for the paths below `dirRel`: the inherited patterns, then the directory's own.
 * All patterns go into one root-relative matcher, so the last match wins across files as in
 * Git. One matcher per file would not do: each applies its own parent exclusions, so a deeper
 * file could not re-include a directory that a shallower one excludes.
 */
async function withGitignore(inherited: Ignore, dirAbs: string, dirRel: string): Promise<Ignore> {
  let text: string;
  try {
    text = await readFile(path.join(dirAbs, ".gitignore"), "utf8");
  } catch {
    return inherited; // unreadable: no patterns
  }
  const depth = dirRel === "" ? 0 : dirRel.split("/").length;
  const patterns = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const valid = patterns
    .map(stripTrailingSpaces)
    .flatMap((line) => rebasePattern(line, depth))
    .filter(canCompilePattern);
  return ignoreFactory({ ignorecase: false })
    .add(inherited)
    .add(valid);
}

/**
 * `ignore` compiles each rule's RegExp lazily on first match and can throw SyntaxError on
 * Git-accepted patterns (e.g. inverted non-ASCII/punctuation ranges or odd trailing backslashes).
 * Probe each rule individually via `.test("a")` — unlike `.ignores("a")`, `.test` sets
 * `checkUnignored = true`, forcing negated (`!`) rules to compile too — and drop uncompilable
 * rules as non-matching so valid sibling patterns still apply.
 */
function canCompilePattern(pattern: string): boolean {
  try {
    ignoreFactory({ ignorecase: false }).add(pattern).test("a");
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/**
 * Git ignores unescaped trailing spaces. Strip them before `ignore` decides whether
 * the last slash is a directory marker or a separator that anchors the pattern.
 */
function stripTrailingSpaces(line: string): string {
  let end = line.length;
  while (line[end - 1] === " ") end--;
  if (end === line.length) return line;

  // Only an odd run of backslashes escapes the first space.
  let start = end;
  while (line[start - 1] === "\\") start--;
  return line.slice(0, end + (end - start) % 2);
}

/**
 * Rewrite a `.gitignore` line from a directory `depth` levels below the root as a root-relative
 * pattern. The directory is written as `*` per level, which needs no escaping of its name and is
 * exact enough because the result only ever matches paths below that directory.
 */
function rebasePattern(line: string, depth: number): string[] {
  if (line.startsWith("#")) return [];
  const negation = line.startsWith("!") ? "!" : "";
  // `ignore` lets a final `**/` match the directory before it. Git matches only those below.
  const body = line.slice(negation.length).replace(/(^|\/)\*\*\/(?=\s*$)/, "$1**/*/");
  if (depth === 0) {
    // `ignore` treats a bare `/**` as top-level only. An unanchored `*` matches at every depth.
    return [negation + body.replace(/^\/\*\*$/, "*")];
  }
  // Rebased, a pattern without a name would match the directory itself.
  if (/^\/?\s*$/.test(body)) return [];
  // A slash before the end anchors a pattern to its directory; otherwise it matches at any depth.
  const anchored = /\/(?!\s*$)/.test(body);
  const below = anchored ? body.replace(/^\//, "") : `**/${body}`;
  return [`${negation}/${"*/".repeat(depth)}${below}`];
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
