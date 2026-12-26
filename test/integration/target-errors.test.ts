import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { lintProject, type RunResult } from "../../src/index.js";

/**
 * A target that cannot be read or parsed gets one finding of its own, and the instance goes on to
 * its other targets.
 */

const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** A project with one rule instance, `local/probe`. A `{ link }` entry becomes a symlink. */
async function project(
  rule: Record<string, unknown>,
  files: Record<string, string | { link: string }>,
  config: Record<string, unknown> = {},
): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-target-errors-")));
  dirs.push(dir);
  const entries: Record<string, string | { link: string }> = {
    ".xlinter.yaml": JSON.stringify({
      version: 1, discovery: "walk", ignore: [".xlinter.yaml", "pack.mjs"], rules: { probe: rule },
      ...config,
    }),
    ...files,
  };
  for (const [name, content] of Object.entries(entries)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    if (typeof content === "string") await writeFile(file, content);
    else await symlink(content.link, file);
  }
  return dir;
}

/** `file[:line] kind: message` per finding. */
function reported(result: RunResult): string[] {
  return result.findings.map(({ kind, message, locator: { file, line } }) =>
    `${line === undefined ? file : `${file}:${line}`} ${kind}: ${message}`);
}

const ALIAS = "cannot parse target: alias *missing has no anchor before it";
const NOT_FOUND = "cannot read target: ENOENT: no such file or directory";
const DANGLING = { link: "no-such-file" };

const nodes = {
  type: "nodes", parse: "yaml", select: "$", assert: [{ path: "$.kind", eq: "app" }],
};
const structured = [
  { name: "nodes", rule: nodes, wrong: "kind: wrong\n", right: "kind: app\n" },
  {
    name: "node-table",
    rule: {
      type: "node-table", parse: "yaml", select: "$.items[*]", key: "$.name",
      rows: { web: { port: { eq: 80 } } },
    },
    wrong: "items: [{ name: web, port: 81 }]\n",
    right: "items: [{ name: web, port: 80 }]\n",
  },
  {
    name: "forbidden-tokens with select",
    rule: { type: "forbidden-tokens", parse: "yaml", select: "$", tokens: ["wrong"] },
    wrong: "kind: wrong\n",
    right: "kind: app\n",
  },
];
const plain = [
  { name: "text", rule: { type: "text", forbid: ["BAD"] } },
  { name: "forbidden-tokens", rule: { type: "forbidden-tokens", tokens: ["BAD"] } },
  { name: "first-heading", rule: { type: "first-heading", pattern: "^Good$" } },
].map((c) => ({ ...c, wrong: "# BAD\n", right: "# Good\n" }));

describe("a broken target does not hide the findings in later ones", () => {
  it.each([
    ...structured.flatMap((c) => [
      {
        ...c, problem: "a syntax error", broken: "kind: [bad\n",
        first: expect.stringMatching(/^a-broken:2 parse-error: cannot parse target: Flow sequence/),
      },
      {
        ...c, problem: "an unresolved alias", broken: "kind: app\nref: *missing\n",
        first: `a-broken:2 parse-error: ${ALIAS}`,
      },
    ]),
    ...[...structured, ...plain].map((c) => ({
      ...c, problem: "a dangling symlink", broken: DANGLING,
      first: `a-broken parse-error: ${NOT_FOUND}`,
    })),
  ])("$name: $problem", async ({ rule, broken, wrong, right, first }) => {
    // The broken file is an error even where the rule only warns.
    const dir = await project(
      { ...rule, severity: "warn" },
      { "a-broken": broken, "b-wrong": wrong, "c-right": right },
    );
    const full = await lintProject({ cwd: dir });
    expect(reported(full)).toEqual([first, expect.stringMatching(/^b-wrong:1 /)]);
    expect(full.findings.map((f) => f.severity)).toEqual(["error", "warn"]);
    expect(full.notes).toEqual([]);

    const onlyWrong = await lintProject({ cwd: dir, paths: ["b-wrong"] });
    expect(reported(onlyWrong)).toEqual([expect.stringMatching(/^b-wrong:1 /)]);
    const onlyRight = await lintProject({ cwd: dir, paths: ["c-right"] });
    expect(reported(onlyRight)).toEqual([]);
    expect(onlyRight.failed).toBe(false);
    const onlyBroken = await lintProject({ cwd: dir, paths: ["a-broken"] });
    expect(reported(onlyBroken)).toEqual([first]);
  });

  it("reports a symlink to a directory on its own path", async () => {
    const dir = await project(
      { type: "text", targets: { include: ["*.md"] }, forbid: ["BAD"] },
      { "a.md": { link: "pages" }, "b.md": "BAD\n", "pages/one.txt": "" },
    );
    expect(reported(await lintProject({ cwd: dir }))).toEqual([
      expect.stringMatching(/^a\.md parse-error: cannot read target: EISDIR: /),
      expect.stringMatching(/^b\.md:1 forbidden: /),
    ]);
  });

  // Root can read a file whatever its mode.
  it.skipIf(process.getuid?.() === 0)("tells how to fix a file it may not read", async () => {
    const dir = await project(nodes, { "a.yaml": "kind: app\n", "b.yaml": "kind: wrong\n" });
    await chmod(path.join(dir, "a.yaml"), 0);
    const result = await lintProject({ cwd: dir });
    expect(reported(result)).toEqual([
      "a.yaml parse-error: cannot read target: EACCES: permission denied",
      expect.stringMatching(/^b\.yaml:1 mismatch: /),
    ]);
    expect(result.findings[0]?.remediation).toBe(
      "Make the file readable (check its permissions, or where it points if it is a symlink), " +
        "or exclude it from the rule's targets.",
    );
  });

  it("still scans an empty file", async () => {
    const dir = await project({ type: "text", require: ["LICENSE"] }, { "a.txt": "" });
    expect(reported(await lintProject({ cwd: dir }))).toEqual([
      'a.txt absence: required text "LICENSE" not found',
    ]);
  });
});

describe("a broken file that other files depend on", () => {
  const stopped = "and may not have checked every target in the lint paths";

  it.each([
    { problem: "an unresolved alias", broken: "version: *missing\n", at: ":1", message: ALIAS },
    { problem: "a dangling symlink", broken: DANGLING, at: "", message: NOT_FOUND },
  ])("cross-file: $problem on either side", async ({ broken, at, message }) => {
    const rule = {
      type: "cross-file", relation: "eq",
      left: { file: "app.yaml", parse: "yaml", value: "$.version" },
      right: { file: "release.yaml", parse: "yaml", value: "$.version" },
    };
    for (const [bad, good] of [["app.yaml", "release.yaml"], ["release.yaml", "app.yaml"]] as const) {
      const dir = await project(rule, {
        [bad]: broken, [good]: "version: 1\n", "other.yaml": "a: 1\n",
      });
      expect(reported(await lintProject({ cwd: dir }))).toEqual([
        `${bad}${at} parse-error: ${message}`,
      ]);
      expect(reported(await lintProject({ cwd: dir, paths: [good] }))).toEqual([
        `. parse-error: stopped at ${bad}${at} ${stopped}: ${message}`,
      ]);
      expect(reported(await lintProject({ cwd: dir, paths: ["other.yaml"] }))).toEqual([]);
    }
  });

  it("index-completeness: an unreadable index fails the pages it must list", async () => {
    const dir = await project(
      { type: "index-completeness", index: "index.md", scope: { include: ["docs/*.md"] } },
      { "index.md": DANGLING, "docs/page.md": "# Page\n", "notes.md": "# Notes\n" },
    );
    expect(reported(await lintProject({ cwd: dir }))).toEqual([
      `index.md parse-error: ${NOT_FOUND}`,
    ]);
    expect(reported(await lintProject({ cwd: dir, paths: ["docs/page.md"] }))).toEqual([
      `. parse-error: stopped at index.md ${stopped}: ${NOT_FOUND}`,
    ]);
    expect(reported(await lintProject({ cwd: dir, paths: ["notes.md"] }))).toEqual([]);
  });
});

describe("plugin rules", () => {
  async function lintWith(check: string): Promise<RunResult> {
    const pack = `
      import { readFile } from "node:fs/promises";
      export const rules = [{
        type: "probe",
        meta: {
          summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r",
          onUnobservable: "error",
          optionsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        },
        async check(ctx) { for (const t of ctx.targets) { ${check} } },
      }];`;
    const cwd = await project(
      { type: "./pack.mjs:probe" },
      { "pack.mjs": pack, "a.md": DANGLING, "b.md": "# B\n" },
      { plugins: ["./pack.mjs"] },
    );
    return lintProject({ cwd });
  }

  it("locates a read error that a rule lets escape", async () => {
    const result = await lintWith("await ctx.readText(t);");
    expect(reported(result)).toEqual([`a.md parse-error: ${NOT_FOUND}`]);
    expect(result.notes).toEqual([]);
  });

  it("keeps the code, cause and unprefixed message for a rule that catches a read error", async () => {
    const result = await lintWith(`
      await ctx.readText(t).catch((e) => {
        ctx.note([t.relPath, e.code, e.cause.code].join(" "));
        ctx.note(e.message);
      });
    `);
    expect(result.findings).toEqual([]);
    expect(result.notes.map((n) => n.message)).toEqual([
      "a.md ENOENT ENOENT",
      "ENOENT: no such file or directory",
    ]);
  });

  it("still reports a rule's own error as a crash, even a file system error", async () => {
    const result = await lintWith("await readFile('/no/such/file');");
    expect(reported(result)).toEqual([
      expect.stringMatching(/^\. unobservable: rule implementation crashed: ENOENT/),
    ]);
    expect(result.notes[0]?.message).toContain("internal error in local/probe");
  });
});
