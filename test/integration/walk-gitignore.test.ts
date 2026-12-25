import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
// XDG_CONFIG_HOME hides the default global excludes file, which Git reads without any config.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  XDG_CONFIG_HOME: "/dev/null",
};
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** A directory outside any Git work tree. `ignores` maps a directory to its `.gitignore` text. */
async function createTree(ignores: Record<string, string>, files: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-walk-gitignore-"));
  dirs.push(dir);
  const contents = new Map(files.map((file) => [file, "x\n"]));
  for (const [owner, text] of Object.entries(ignores)) {
    contents.set(path.posix.join(owner, ".gitignore"), text);
  }
  for (const [file, text] of contents) {
    const abs = path.join(dir, file);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  return dir;
}

async function listTargets(dir: string, discovery: string, roots?: string[]): Promise<string[]> {
  await writeFile(path.join(dir, ".xlinter.yaml"), JSON.stringify({
    version: 1,
    discovery,
    ...(roots ? { roots: roots.map((root) => ({ path: root })) } : {}),
  }));
  const { stdout } = await execFileAsync(process.execPath, [cliPath, "--list-targets"], {
    cwd: dir, env, timeout: 20_000,
  });
  return withoutSetupFiles(stdout.split("\n"));
}

async function gitListing(dir: string): Promise<string[]> {
  await execFileAsync("git", ["init", "--quiet"], { cwd: dir, env });
  const { stdout } = await execFileAsync(
    "git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: dir, env },
  );
  return withoutSetupFiles(stdout.split("\0"));
}

function withoutSetupFiles(files: string[]): string[] {
  return files
    .filter((file) => file !== "" && !/^(?:.*\/)?\.(?:gitignore|xlinter\.yaml)$/.test(file))
    .sort();
}

interface Shape {
  name: string;
  ignores: Record<string, string>;
  kept: string[];
  excluded: string[];
}

const shapes: Shape[] = [
  {
    name: "a pattern in a subdirectory",
    ignores: { ".": "root-ignored.txt\n", sub: "secret.txt\n" },
    kept: ["secret.txt", "sub/kept.txt"],
    excluded: ["root-ignored.txt", "sub/secret.txt", "sub/deep/secret.txt"],
  },
  {
    name: "patterns anchored to the declaring directory",
    ignores: { "a/b": "/top.txt\ndir/leaf.txt\nany.txt\nout/\n**/far/end.txt\nall/**\n" },
    kept: [
      "top.txt", "any.txt", "a/top.txt", "a/any.txt", "a/b/c/top.txt", "a/b/c/dir/leaf.txt",
      "dir/leaf.txt", "a/b/c/out", "a/b/c/all/x.txt",
    ],
    excluded: [
      "a/b/top.txt", "a/b/dir/leaf.txt", "a/b/any.txt", "a/b/c/d/any.txt", "a/b/out/x.txt",
      "a/b/d/out/x.txt", "a/b/far/end.txt", "a/b/c/d/far/end.txt", "a/b/all/d/x.txt",
    ],
  },
  {
    name: "a deeper file overriding a shallower one",
    ignores: { ".": "*.log\n!note.md\n", sub: "!keep.log\nnote.md\n", "sub/deep": "keep.log\n!note.md\n" },
    kept: ["note.md", "sub/keep.log", "sub/other/keep.log", "sub/deep/note.md"],
    excluded: ["keep.log", "sub/drop.log", "sub/note.md", "sub/deep/keep.log", "other/keep.log"],
  },
  {
    name: "files under an excluded directory",
    ignores: { ".": "build/\n", build: "!out.txt\n", sub: "gen/\n!gen/keep.txt\n", "sub/gen": "!keep.txt\n" },
    kept: ["sub/keep.txt"],
    excluded: ["build/out.txt", "sub/gen/keep.txt", "sub/build/x.txt"],
  },
  {
    name: "a directory that a deeper file re-includes",
    ignores: { ".": "cache/\n*.tmp\n", sub: "!cache/\n" },
    kept: ["sub/cache/a.txt", "sub/cache/d/a.txt", "sub/d/cache/a.txt"],
    excluded: ["cache/a.txt", "other/cache/a.txt", "sub/cache/b.tmp"],
  },
  {
    name: "everything excluded except one name",
    ignores: { sub: "*\n!keep.txt\n!d/\n" },
    kept: ["a.txt", "sub/keep.txt", "sub/d/keep.txt"],
    excluded: ["sub/a.txt", "sub/d/a.txt", "sub/e/keep.txt"],
  },
  {
    name: "patterns that match every directory",
    ignores: { a: "**/\n!/b/\n", c: "d/**/\n" },
    kept: ["a/x.txt", "a/b/x.txt", "c/x.txt", "c/d/x.txt"],
    excluded: ["a/e/x.txt", "a/b/f/x.txt", "c/d/e/x.txt"],
  },
  {
    name: "a directory globstar below a root entry",
    ignores: { ".": "b/**/\n" },
    kept: ["f", "b/f", "other/b/c/f"],
    excluded: ["b/c/f", "b/c/d/f"],
  },
  {
    name: "a root globstar followed by a directory exception",
    ignores: { ".": "/**\n!/b/\n!.gitignore\n!keep\n" },
    kept: ["keep", "b/keep"],
    excluded: ["f", "b/f", "b/c/f"],
  },
  {
    name: "a negated root globstar restoring a nested file",
    ignores: { ".": "b/f\n!/**\n*.log\n" },
    kept: ["f", "b/f", "b/c/f"],
    excluded: ["b/c/debug.log"],
  },
  {
    name: "globstars relative to nested ignore files",
    ignores: { sub: "/**\n!/b/\n", other: "b/f\n!/**\n" },
    kept: ["b/f", "other/b/f"],
    excluded: ["sub/f", "sub/b/f", "sub/b/c/f"],
  },
  {
    name: "root globstars with trailing spaces and escaped names",
    ignores: { ".": "b/f\r\n!/**  \r\n/b/**/  \r\n\\!keep\n\\#name\n/top\n" },
    kept: ["b/f", "b/top", "keep"],
    excluded: ["b/c/f", "top", "d/!keep", "#name"],
  },
  {
    name: "comments, escapes, blank lines and line endings",
    ignores: {
      sub: "\uFEFFbom.txt\r\n# note.txt\r\n\r\n   \r\n/\r\n!\r\n!/\r\n\\#hash.txt\r\n\\!bang.txt\r\nspaced.txt  \r\nout/  \r\nlast.txt",
    },
    kept: ["sub/note.txt", "sub/# note.txt", "sub/d/note.txt"],
    excluded: [
      "sub/bom.txt", "sub/#hash.txt", "sub/d/#hash.txt", "sub/!bang.txt", "sub/spaced.txt",
      "sub/out/x.txt", "sub/d/out/x.txt", "sub/last.txt",
    ],
  },
  {
    name: "a directory name that holds pattern characters",
    ignores: { "#a [1] {b}!": "/secret.txt\n*.log\n" },
    kept: ["#a [1] {b}!/kept.txt", "#a [1] {b}!/d/secret.txt", "#a 1 {b}!/secret.txt"],
    excluded: ["#a [1] {b}!/secret.txt", "#a [1] {b}!/d/x.log"],
  },
];

describe("nested .gitignore files", () => {
  it.each(shapes)("walking matches Git for $name", async ({ ignores, kept, excluded }) => {
    const dir = await createTree(ignores, [...kept, ...excluded]);
    const expected = [...kept].sort();
    // `auto` walks here because the tree is not a repository until `gitListing` makes it one.
    expect(await listTargets(dir, "auto")).toEqual(expected);
    expect(await listTargets(dir, "walk")).toEqual(expected);
    expect(await gitListing(dir)).toEqual(expected);
    expect(await listTargets(dir, "walk")).toEqual(expected);
  });

  it.each(["auto", "walk"])("%s discovery applies them in every root", async (discovery) => {
    const dir = await createTree(
      { one: "secret.txt\n", "one/deep": "!secret.txt\n/local.txt\n", two: "/local.txt\n" },
      [
        "one/kept.txt", "one/secret.txt", "one/deep/secret.txt", "one/deep/local.txt",
        "two/local.txt", "two/secret.txt", "two/deep/local.txt",
      ],
    );
    const expected = [
      "one/deep/secret.txt", "one/kept.txt", "two/deep/local.txt", "two/secret.txt",
    ];
    expect(await listTargets(dir, discovery, ["one", "two"])).toEqual(expected);
    expect(await listTargets(dir, discovery, [".", "one"])).toEqual(expected);
    expect(await listTargets(dir, discovery, ["one/deep", "."])).toEqual(expected);
  });
});
