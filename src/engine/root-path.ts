import path from "node:path";
import type { ResolvedConfig } from "../config/types.js";

/**
 * Normalize a configured root path lexically: `/` separators, no leading `./`,
 * no trailing `/` (except `/` itself or a Windows drive root), and `.` for the
 * entry config directory. Does not inspect the filesystem.
 */
export function normalizeRootPath(raw: string): string {
  const posix = raw.split(path.sep).join("/");
  const normalized = path.posix.normalize(posix);
  if (normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.length > 1 && normalized.endsWith("/")
    ? normalized.slice(0, -1)
    : normalized;
}

/** Join a normalized root (missing reads as `.`) with a root-relative POSIX file path. */
export function joinRootPath(root: string | undefined, file: string): string {
  return path.posix.join(root ?? ".", file);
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
