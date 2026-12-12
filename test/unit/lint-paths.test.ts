import { describe, expect, it } from "vitest";
import { lintPathMatcher, type PathFsOps, type PathStat } from "../../src/engine/engine.js";
import type { TargetRoot } from "../../src/rule/types.js";

interface FakeEntry {
  kind: "dir" | "file" | "symlink";
  real?: string;
  targetIsDir?: boolean;
  ino: number;
}

function makeStat(kind: FakeEntry["kind"], ino: number): PathStat {
  return {
    isDirectory: () => kind === "dir",
    isSymbolicLink: () => kind === "symlink",
    dev: 1,
    ino,
  };
}

function fakeFs(entries: Record<string, FakeEntry>, foldCase: boolean): PathFsOps {
  const key = (p: string) => (foldCase ? p.normalize("NFKC").toLowerCase() : p);
  const byKey = new Map<string, { disk: string; entry: FakeEntry }>();
  for (const [disk, entry] of Object.entries(entries)) {
    byKey.set(key(disk), { disk, entry });
  }
  const lookup = (p: string) => {
    const hit = byKey.get(key(p));
    if (!hit) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    return hit;
  };
  return {
    async lstat(p) {
      const { entry } = lookup(p);
      return makeStat(entry.kind, entry.ino);
    },
    async stat(p) {
      const { entry } = lookup(p);
      if (entry.kind === "symlink") {
        if (entry.real === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return { isDirectory: () => entry.targetIsDir === true };
      }
      return { isDirectory: () => entry.kind === "dir" };
    },
    async realpath(p) {
      const { disk, entry } = lookup(p);
      if (entry.kind === "symlink") {
        if (entry.real === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return entry.real;
      }
      return disk;
    },
    async readdir(p) {
      const prefix = `${lookup(p).disk}/`;
      return Object.keys(entries)
        .filter((disk) => disk.startsWith(prefix) && !disk.slice(prefix.length).includes("/"))
        .map((disk) => disk.slice(prefix.length));
    },
  };
}

describe("lintPathMatcher", () => {
  const root: TargetRoot = { absPath: "/repo", kind: "repo" };

  it("matches case, Unicode normalization, and symlinks on a folding filesystem", async () => {
    const ops = fakeFs(
      {
        "/repo": { kind: "dir", ino: 1 },
        "/repo/docs": { kind: "dir", ino: 2 },
        "/repo/docs/alpha.md": { kind: "file", ino: 3 },
        "/repo/docs/cafe\u0301.md": { kind: "file", ino: 4 },
        "/repo/docs-link": { kind: "symlink", real: "/repo/docs", targetIsDir: true, ino: 5 },
        "/repo/docs/link.md": { kind: "symlink", real: "/repo/docs/alpha.md", targetIsDir: false, ino: 6 },
        "/repo/docs/dangling.md": { kind: "symlink", ino: 7 },
      },
      true,
    );

    const upperFile = await lintPathMatcher(["docs/ALPHA.md"], "/repo", [root], ops);
    expect(upperFile?.("/repo/docs/alpha.md")).toBe(true);
    expect(upperFile?.("/repo/docs/cafe\u0301.md")).toBe(false);

    const nfcFile = await lintPathMatcher(["docs/caf\u00e9.md"], "/repo", [root], ops);
    expect(nfcFile?.("/repo/docs/cafe\u0301.md")).toBe(true);

    const upperDirLink = await lintPathMatcher(["DOCS-LINK"], "/repo", [root], ops);
    expect(upperDirLink?.("/repo/docs/alpha.md")).toBe(true);
    expect(upperDirLink?.("/repo/docs-link")).toBe(true);

    // File symlink matches its own on-disk entry, not its symlink target.
    const upperFileLink = await lintPathMatcher(["docs/LINK.md"], "/repo", [root], ops);
    expect(upperFileLink?.("/repo/docs/link.md")).toBe(true);
    expect(upperFileLink?.("/repo/docs/alpha.md")).toBe(false);

    const upperDangling = await lintPathMatcher(["docs/DANGLING.md"], "/repo", [root], ops);
    expect(upperDangling?.("/repo/docs/dangling.md")).toBe(true);
  });

  it("keeps distinct-case files separate on a case-sensitive filesystem", async () => {
    const ops = fakeFs(
      {
        "/repo": { kind: "dir", ino: 1 },
        "/repo/docs": { kind: "dir", ino: 2 },
        "/repo/docs/alpha.md": { kind: "file", ino: 3 },
        "/repo/docs/ALPHA.md": { kind: "file", ino: 4 },
      },
      false,
    );

    const match = await lintPathMatcher(["docs/ALPHA.md"], "/repo", [root], ops);
    expect(match?.("/repo/docs/ALPHA.md")).toBe(true);
    expect(match?.("/repo/docs/alpha.md")).toBe(false);
  });
});
