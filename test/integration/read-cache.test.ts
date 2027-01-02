import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as servicesMod from "../../src/engine/services.js";
import { lintProject } from "../../src/index.js";
import * as parseMod from "../../src/structured/parse.js";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

async function makeProject(
  config: Record<string, unknown>,
  files: Record<string, string | { link: string }>,
): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-read-cache-")));
  dirs.push(dir);
  const all: Record<string, string | { link: string }> = {
    ".xlinter.yaml": JSON.stringify({ version: 1, discovery: "walk", ignore: [".xlinter.yaml", "pack.mjs"], ...config }),
    ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    if (typeof content === "string") await writeFile(file, content);
    else await symlink(content.link, file);
  }
  return dir;
}

function spyReadsAndParses() {
  const reads = new Map<string, number>();
  const parses = new Map<string, number>();
  const origServices = servicesMod.realServices;
  vi.spyOn(servicesMod, "realServices").mockImplementation(() => {
    const base = origServices();
    return {
      ...base,
      fs: {
        ...base.fs,
        readText(absPath) {
          reads.set(absPath, (reads.get(absPath) ?? 0) + 1);
          return base.fs.readText(absPath);
        },
      },
    };
  });
  const origParse = parseMod.parseStructured;
  vi.spyOn(parseMod, "parseStructured").mockImplementation((file, content, format, embedded) => {
    parses.set(`${file}:${format}`, (parses.get(`${file}:${format}`) ?? 0) + 1);
    return origParse(file, content, format, embedded);
  });
  return { reads, parses };
}

describe("built-in read and parse reuse within one lintProject run", () => {
  it("reuses reads/parses across built-ins while separating formats and text reads", async () => {
    const dir = await makeProject(
      {
        rules: {
          "yaml-a": { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml", select: "$", assert: [{ path: "$.owner", eq: "acme" }] },
          "yaml-b": { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml", select: "$", assert: [{ path: "$.tier", eq: "core" }] },
          "multi-a": { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml-multi", select: "$", assert: [{ path: "$.owner", eq: "acme" }] },
          "multi-b": { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml-multi", select: "$", assert: [{ path: "$.tier", eq: "core" }] },
          "fm-a": { type: "nodes", targets: { include: ["doc.md"] }, parse: "frontmatter", select: "$", assert: [{ path: "$.title", eq: "Guide" }] },
          "fm-b": { type: "nodes", targets: { include: ["doc.md"] }, parse: "frontmatter", select: "$", assert: [{ path: "$.status", eq: "ready" }] },
          heading: { type: "first-heading", targets: { include: ["doc.md"] }, pattern: "^Guide$" },
          body: { type: "text", targets: { include: ["doc.md"] }, require: ["Welcome"] },
        },
      },
      { "app.yaml": "owner: acme\ntier: core\n", "doc.md": "---\ntitle: Guide\nstatus: ready\n---\n\n# Guide\n\nWelcome\n" },
    );

    const { reads, parses } = spyReadsAndParses();
    expect((await lintProject({ cwd: dir })).failed).toBe(false);
    expect([reads.get(path.join(dir, "app.yaml")), parses.get("app.yaml:yaml"), parses.get("app.yaml:yaml-multi")]).toEqual([2, 1, 1]);
    expect([reads.get(path.join(dir, "doc.md")), parses.get("doc.md:frontmatter")]).toEqual([2, 1]);
  });

  it("isolates plugin rules with fresh reads and protects built-ins from plugin mutations", async () => {
    const meta = 'summary: "s", docsFile: "/dev/null", defaultSeverity: "error", remediation: "r", onUnobservable: "error", optionsSchema: { safeParse: (v) => ({ success: true, data: v }) }';
    const pack = `export const rules = [
      { type: "mutator", meta: { ${meta}, aliases: ["mutator-alias"] }, async check(ctx) {
        for (const t of ctx.targets) {
          const root = (await ctx.readDoc(t, "yaml")).roots[0].value;
          root.owner = "tampered"; root.nested.tier = "broken"; root.items.push("extra");
        }
      }},
      { type: "observer", meta: { ${meta} }, async check(ctx) {
        for (const t of ctx.targets) ctx.note(JSON.stringify((await ctx.readDoc(t, "yaml")).roots[0].value));
      }},
    ];\n`;
    const dir = await makeProject(
      {
        plugins: ["./pack.mjs"],
        rules: {
          "a-before": { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml", select: "$", assert: [{ path: "$.owner", eq: "acme" }] },
          "b-mutator": { type: "mutator-alias", targets: { include: ["app.yaml"] } },
          "c-after": { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml", select: "$", assert: [{ path: "$.owner", eq: "acme" }, { path: "$.nested.tier", eq: "core" }, { path: "$.items", eq: ["one"] }] },
          "d-observer": { type: "./pack.mjs:observer", targets: { include: ["app.yaml"] } },
        },
      },
      { "pack.mjs": pack, "app.yaml": "owner: acme\nnested:\n  tier: core\nitems:\n  - one\n" },
    );

    const { reads, parses } = spyReadsAndParses();
    const res = await lintProject({ cwd: dir });
    expect(res.failed).toBe(false);
    expect([reads.get(path.join(dir, "app.yaml")), parses.get("app.yaml:yaml")]).toEqual([3, 3]);
    expect(res.notes.some((n) => n.message === '{"owner":"acme","nested":{"tier":"core"},"items":["one"]}')).toBe(true);
  });

  it("does not cache failed reads or parses so each built-in rule reports its own parse-error", async () => {
    const rule = { type: "nodes", targets: { include: ["*.yaml"] }, parse: "yaml", select: "$", assert: [{ path: "$.a", eq: 1 }] };
    const dir = await makeProject(
      { rules: { first: rule, second: rule } },
      { "alias.yaml": "a: *missing\n", "broken.yaml": "a: [unclosed\n", "dangling.yaml": { link: "missing.yaml" } },
    );

    const { reads, parses } = spyReadsAndParses();
    const res = await lintProject({ cwd: dir });
    expect([reads.get(path.join(dir, "alias.yaml")), parses.get("alias.yaml:yaml")]).toEqual([2, 2]);
    expect([reads.get(path.join(dir, "broken.yaml")), parses.get("broken.yaml:yaml")]).toEqual([2, 2]);
    expect(reads.get(path.join(dir, "dangling.yaml"))).toBe(2);
    expect(res.findings.map((f) => `${f.ruleId}:${f.locator.file}:${f.kind}`)).toEqual([
      "local/first:alias.yaml:parse-error", "local/second:alias.yaml:parse-error",
      "local/first:broken.yaml:parse-error", "local/second:broken.yaml:parse-error",
      "local/first:dangling.yaml:parse-error", "local/second:dangling.yaml:parse-error",
    ]);
  });

  it("does not share cache across separate lintProject runs", async () => {
    const dir = await makeProject(
      { rules: { check: { type: "nodes", targets: { include: ["app.yaml"] }, parse: "yaml", select: "$", assert: [{ path: "$.owner", eq: "acme" }] } } },
      { "app.yaml": "owner: acme\n" },
    );
    const { reads, parses } = spyReadsAndParses();
    expect((await lintProject({ cwd: dir })).failed).toBe(false);
    await writeFile(path.join(dir, "app.yaml"), "owner: other\n");
    expect((await lintProject({ cwd: dir })).failed).toBe(true);
    expect([reads.get(path.join(dir, "app.yaml")), parses.get("app.yaml:yaml")]).toEqual([2, 2]);
  });
});
