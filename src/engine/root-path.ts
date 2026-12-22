import path from "node:path";
import type { ResolvedConfig } from "../config/types.js";

/**
 * Normalize a configured root path lexically: `/` separators, no leading `./`,
 * no trailing `/` (except `/` itself or a Windows drive root), and `.` for the
 * entry config directory. Does not inspect the filesystem.
 */
export function normalizeRootPath(raw: string, paths = path): string {
  const slashed = paths.normalize(raw).split(paths.sep).join("/");
  if (paths.sep === "\\" && /^[A-Za-z]:\/$/.test(slashed)) return slashed;
  return slashed.length > 1 && slashed.endsWith("/") ? slashed.slice(0, -1) : slashed;
}

/** Join a normalized root (missing reads as `.`) with a root-relative POSIX file path. */
export function joinRootPath(root: string | undefined, file: string, paths = path): string {
  const base = root ?? ".";
  if (file === ".") return base;
  // A markdownlint config on another Windows volume has an absolute locator.
  const joined = paths.isAbsolute(file) ? paths.normalize(file) : paths.join(base, file);
  return joined.split(paths.sep).join("/");
}

/** True unless `.` is the run's only normalized root. */
export function shouldEmitRoot(normalizedRoots: Iterable<string>): boolean {
  const unique = new Set(normalizedRoots);
  return unique.size > 1 || (unique.size === 1 && !unique.has("."));
}

/** Map each resolved root's absolute lexical path to its normalized configured spelling. */
export function rootPathMap(config: Pick<ResolvedConfig, "file" | "roots">): Map<string, string> {
  const baseDir = path.dirname(config.file);
  return new Map(
    config.roots.map((r) => [path.resolve(baseDir, r.path), normalizeRootPath(r.path)]),
  );
}
