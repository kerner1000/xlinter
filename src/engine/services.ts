import { readFile, lstat, readlink } from "node:fs/promises";
import { UnavailableError, type FsNodeInfo } from "../rule/types.js";

export interface FsService {
  readText(absPath: string): Promise<string>;
  stat(absPath: string): Promise<FsNodeInfo>;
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
  return {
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
}
