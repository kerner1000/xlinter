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

  it("matches targets under a symlinked root when given a parent of its physical target", async () => {
    const linkedRoot: TargetRoot = { absPath: "/workspace/link-root", kind: "repo" };
    const ops = fakeFs(
      {
        "/workspace": { kind: "dir", ino: 1 },
        "/workspace/link-root": {
          kind: "symlink",
          real: "/external/parent/real-root",
          targetIsDir: true,
          ino: 2,
        },
        "/workspace/other-root": { kind: "dir", ino: 3 },
        "/external": { kind: "dir", ino: 4 },
        "/external/parent": { kind: "dir", ino: 5 },
        "/external/parent/real-root": { kind: "dir", ino: 6 },
        "/external/sibling": { kind: "dir", ino: 7 },
      },
      false,
    );

    const byParent = await lintPathMatcher(["/external/parent"], "/workspace", [linkedRoot], ops);
    expect(byParent?.("/workspace/link-root/docs/alpha.md")).toBe(true);
    expect(byParent?.("/workspace/other-root/docs/alpha.md")).toBe(false);

    const bySibling = await lintPathMatcher(["/external/sibling"], "/workspace", [linkedRoot], ops);
    expect(bySibling?.("/workspace/link-root/docs/alpha.md")).toBe(false);
  });

  it("disambiguates NFKC-colliding symlink entries by dev and ino", async () => {
    const statOf = (kind: FakeEntry["kind"], dev: number, ino: number): PathStat => ({
      isDirectory: () => kind === "dir",
      isSymbolicLink: () => kind === "symlink",
      dev,
      ino,
    });
    const makeOps = (queryDev: number, queryIno: number): PathFsOps => {
      const stats = new Map<string, PathStat>([
        ["/repo", statOf("dir", 1, 1)],
        ["/repo/docs", statOf("dir", 1, 2)],
        ["/repo/docs/FI.md", statOf("symlink", queryDev, queryIno)],
        ["/repo/docs/fi.md", statOf("symlink", 2, 20)],
        ["/repo/docs/Fi.md", statOf("symlink", 1, 10)],
        ["/repo/docs/\ufb01.md", statOf("symlink", 1, 20)],
      ]);
      return {
        async lstat(p) {
          const st = stats.get(p);
          if (!st) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
          return st;
        },
        async stat(p) {
          const st = stats.get(p);
          if (!st) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
          return { isDirectory: () => st.isDirectory() };
        },
        async realpath(p) {
          return p;
        },
        async readdir(p) {
          if (p === "/repo/docs") return ["fI.md", "fi.md", "Fi.md", "\ufb01.md"];
          return [];
        },
      };
    };

    const match = await lintPathMatcher(["docs/FI.md"], "/repo", [root], makeOps(1, 20));
    expect(match?.("/repo/docs/\ufb01.md")).toBe(true);
    expect(match?.("/repo/docs/fi.md")).toBe(false);
    expect(match?.("/repo/docs/Fi.md")).toBe(false);

    const noMatch = await lintPathMatcher(["docs/FI.md"], "/repo", [root], makeOps(9, 99));
    expect(noMatch?.("/repo/docs/\ufb01.md")).toBe(false);
    expect(noMatch?.("/repo/docs/fi.md")).toBe(false);
    expect(noMatch?.("/repo/docs/Fi.md")).toBe(false);
    expect(noMatch?.("/repo/docs/FI.md")).toBe(true);
  });
});
