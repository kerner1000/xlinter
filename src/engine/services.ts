import { readFile, lstat, readdir, readlink, stat } from "node:fs/promises";
import path from "node:path";
import { UnavailableError, type FsNodeInfo } from "../rule/types.js";

export interface FsService {
  readText(absPath: string): Promise<string>;
  stat(absPath: string): Promise<FsNodeInfo>;
}

// Keep the directory cache private to this invocation without extending the public
// Services interface or changing stat's non-following, best-effort contract.
type DirectoryCache = Map<string, Promise<Set<string>>>;
const listings = new WeakMap<FsService, DirectoryCache>();

export type Sibling =
  | { kind: "file" | "directory" | "missing" | "special" | "link-dir" | "dangling" | "loop" }
  | { kind: "spelling"; name: string }
  | { kind: "inaccessible"; code: string };

export async function inspectSibling(fs: FsService, dir: string, name: string): Promise<Sibling> {
  const cache = listings.get(fs);
  if (!cache) throw new UnavailableError("directory listing");
  let link = false;
  try {
    let listing = cache.get(dir);
    if (!listing) {
      listing = readdir(dir).then((entries) => new Set(entries));
      cache.set(dir, listing);
    }
    const names = await listing;
    if (!names.has(name)) {
      // Fold only to suggest a repair. An alias never satisfies the check.
      const folded = name.normalize().toLowerCase();
      const variant = [...names].filter((n) => n.normalize().toLowerCase() === folded).sort()[0];
      return variant === undefined ? { kind: "missing" } : { kind: "spelling", name: variant };
    }
    const file = path.join(dir, name);
    const entry = await lstat(file);
    link = entry.isSymbolicLink();
    const resolved = link ? await stat(file) : entry;
    if (resolved.isFile()) return { kind: "file" };
    if (resolved.isDirectory()) return { kind: link ? "link-dir" : "directory" };
    return { kind: "special" };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && typeof error.code === "string")) throw error;
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return { kind: link ? "dangling" : "missing" };
    }
    if (error.code === "ELOOP") return { kind: "loop" };
    return { kind: "inaccessible", code: error.code };
  }
}

export interface GitService {
  mergeBase(a: string, b: string): Promise<string>;
  diffStatus(baseRef: string): Promise<{ status: string; path: string }[]>;
  lsFiles(): Promise<string[]>;
}

export interface HttpService {
  getJson(url: string): Promise<{ status: number; body: unknown }>;
}

export interface ExecService {
  run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Filesystem operations are available. Git, HTTP and exec methods reject with UnavailableError. */
export interface Services {
  fs: FsService;
  git: GitService;
  http: HttpService;
  exec: ExecService;
}

export function realServices(): Services {
  const services: Services = {
    fs: {
      async readText(absPath) {
        return readFile(absPath, { encoding: "utf8" });
      },
      async stat(absPath) {
        try {
          const st = await lstat(absPath);
          if (st.isSymbolicLink()) {
            return {
              nodeType: "symlink",
              symlinkTarget: await readlink(absPath),
            };
          }
          if (st.isDirectory()) return { nodeType: "dir" };
          return { nodeType: "file", size: st.size };
        } catch {
          return { nodeType: "missing" };
        }
      },
    },
    git: {
      mergeBase: () => Promise.reject(new UnavailableError("git-base")),
      diffStatus: () => Promise.reject(new UnavailableError("git-base")),
      lsFiles: () => Promise.reject(new UnavailableError("git-base")),
    },
    http: {
      getJson: () => Promise.reject(new UnavailableError("network")),
    },
    exec: {
      run: (cmd) => Promise.reject(new UnavailableError(`subprocess:${cmd}`)),
    },
  };
  listings.set(services.fs, new Map());
  return services;
}
