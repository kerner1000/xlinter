import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { validateRawConfig } from "../../src/config/schema.js";
import { lintProject, type RunResult } from "../../src/index.js";

const fixtureDirs: string[] = [];

afterAll(async () => {
  for (const dir of fixtureDirs) await rm(dir, { recursive: true, force: true });
});

interface Entry {
  file?: string;
  root?: string;
  reason: string;
}

const entry = (e: Entry) => ({ rule: "local/pairing", file: "AGENTS.md", ...e });

/**
 * Roots `one` and `two` each hold AGENTS.md and lack CLAUDE.md, so the rule reports one absence at
 * AGENTS.md in each. A file name in `paired` gives that root its CLAUDE.md.
 */
async function project(
  exemptions: Entry[],
  { paired = [], config = {}, files = {} }: {
    paired?: string[];
    config?: Record<string, unknown>;
    files?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-exemption-root-")));
  fixtureDirs.push(dir);
  const contents: Record<string, unknown> = {
    ".xlinter.yaml": {
      version: 1,
      discovery: "walk",
      roots: [{ path: "one" }, { path: "two" }],
      rules: {
        pairing: {
          type: "file-pairing",
          targets: { include: ["AGENTS.md", "CLAUDE.md"] },
          left: "AGENTS.md",
          right: "CLAUDE.md",
        },
      },
      exemptions: exemptions.map(entry),
      ...config,
    },
    "one/AGENTS.md": "# One",
    "two/AGENTS.md": "# Two",
    ...Object.fromEntries(paired.map((root) => [`${root}/CLAUDE.md`, "# Pair"])),
    ...files,
  };
  for (const [name, content] of Object.entries(contents)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(
      path.join(dir, name),
      typeof content === "string" ? `${content}\n` : JSON.stringify(content),
    );
  }
  return dir;
}

/** The roots whose absence is still reported. */
const reportedRoots = (r: RunResult) =>
  r.findings.filter((f) => f.kind === "absence").map((f) => f.root);
const audits = (r: RunResult) => r.findings.filter((f) => f.ruleType === "exemptions");
const auditMessages = (r: RunResult) => audits(r).map((f) => f.message);
/** Which root each suppression happened in, and the reason of the entry that did it. */
const exempted = (r: RunResult) =>
  r.notes
    .filter((n) => n.message.startsWith("exempted: "))
    .map((n) => [n.root, /\(([^()]*)\)$/.exec(n.message)?.[1]]);

describe("exemption root", () => {
  it("suppresses only in the named root", async () => {
    const result = await lintProject({ cwd: await project([{ root: "one", reason: "r1" }]) });
    expect(exempted(result)).toEqual([["one", "r1"]]);
    expect(reportedRoots(result)).toEqual(["two"]);
    expect(auditMessages(result)).toEqual([]);
  });

  it("without a root, still suppresses in every root", async () => {
    const result = await lintProject({ cwd: await project([{ reason: "all" }]) });
    expect(exempted(result)).toEqual([["one", "all"], ["two", "all"]]);
    expect(result.findings).toEqual([]);
  });

  it("reports a stale entry although another root lacks the same file", async () => {
    const dir = await project([{ root: "one", reason: "r1" }], { paired: ["one"] });
    const result = await lintProject({ cwd: dir });
    expect(reportedRoots(result)).toEqual(["two"]);
    expect(auditMessages(result)).toEqual([
      expect.stringContaining('local/pairing on AGENTS.md in root "one" suppressed nothing'),
    ]);
    expect(audits(result)[0]).not.toHaveProperty("root");
  });

  it("identifies each scoped exemption when a child config disables the rule", async () => {
    const cwd = await project([{ root: "one", reason: "r1" }, { root: "two", reason: "r2" }]);
    const configFile = path.join(cwd, "child.yaml");
    await writeFile(configFile, JSON.stringify({
      version: 1,
      extends: ["./.xlinter.yaml"],
      rules: { pairing: "off" },
    }));

    const options = { cwd, configFile };
    const messages = auditMessages(await lintProject(options));
    expect(messages).toEqual([
      expect.stringContaining('in root "one"'),
      expect.stringContaining('in root "two"'),
    ]);
    expect(auditMessages(await lintProject({ ...options, paths: ["two/AGENTS.md"] }))).toEqual([
      messages[1],
    ]);
  });

  it("reports a root that is not configured", async () => {
    const dir = await project([{ root: "tow", reason: "typo" }, { reason: "all" }]);
    const result = await lintProject({ cwd: dir });
    expect(result.failed).toBe(true);
    expect(result.findings).toEqual([
      expect.objectContaining({
        ruleType: "exemptions",
        severity: "error",
        message:
          'exemption for local/pairing on AGENTS.md names root "tow", which is not a configured root',
        locator: { file: "AGENTS.md" },
        remediation: expect.stringContaining("`roots`"),
      }),
    ]);
    expect(result.findings[0]).not.toHaveProperty("root");
    expect(result.summary.exemptionErrors).toBe(1);
  });

  describe("next to an entry without a root", () => {
    const rooted = { root: "one", reason: "r1" };
    const general = { reason: "all" };

    it.each([
      ["first", [rooted, general]],
      ["last", [general, rooted]],
    ])("covers its own root when listed %s", async (_position, entries) => {
      const result = await lintProject({ cwd: await project(entries) });
      expect(exempted(result)).toEqual([["one", "r1"], ["two", "all"]]);
      expect(result.findings).toEqual([]);
    });

    it("leaves the general entry stale when nothing else is missing", async () => {
      const dir = await project([general, rooted], { paired: ["two"] });
      const result = await lintProject({ cwd: dir });
      expect(exempted(result)).toEqual([["one", "r1"]]);
      expect(auditMessages(result)).toEqual([
        expect.stringMatching(/on AGENTS\.md suppressed nothing — entries with `root` cover it/),
      ]);
    });

    it("does not say so when the entry with a root is stale too", async () => {
      const dir = await project([general, rooted], { paired: ["one", "two"] });
      expect(auditMessages(await lintProject({ cwd: dir }))).toEqual([
        expect.stringContaining("on AGENTS.md suppressed nothing — the target passes"),
        expect.stringContaining('on AGENTS.md in root "one" suppressed nothing — the target passes'),
      ]);
    });
  });

  it("blames a present-but-wrong value only on the entry that covers its root", async () => {
    const dir = await project([], {
      config: {
        rules: {
          port: { type: "nodes", parse: "yaml", select: "$", targets: { include: ["app.yaml"] },
            assert: [{ path: "$.port", required: true, eq: 80 }] },
        },
        exemptions: [
          { rule: "local/port", file: "app.yaml", reason: "all" },
          { rule: "local/port", file: "app.yaml", root: "one", reason: "r1" },
        ],
      },
      files: { "one/app.yaml": "port: 81", "two/app.yaml": "port: 80" },
    });
    expect(auditMessages(await lintProject({ cwd: dir }))).toEqual([
      expect.stringContaining("on app.yaml suppressed nothing"),
      expect.stringContaining('on app.yaml in root "one" cannot cover a present-but-wrong value'),
    ]);
  });

  it("reports a second entry for the same root, however either is spelled", async () => {
    const dir = await project([{ root: "one", reason: "r1" }, { root: "./one/", reason: "again" }]);
    const result = await lintProject({ cwd: dir });
    expect(exempted(result)).toEqual([["one", "r1"]]);
    expect(auditMessages(result)).toEqual([
      expect.stringMatching(/^duplicate exemption .* in root "\.\/one\/" .* same rule, file, and root$/),
    ]);
  });

  it("matches the root as a relative, dotted, or absolute path", async () => {
    for (const spell of [
      () => "one",
      () => "./one/",
      () => "two/../one",
      (dir: string) => path.join(dir, "one"),
    ]) {
      const dir = await project([]);
      const root = spell(dir);
      const config = {
        version: 1,
        extends: ["./.xlinter.yaml"],
        exemptions: [entry({ root, reason: "r1" })],
      };
      await writeFile(path.join(dir, "entry.yaml"), JSON.stringify(config));
      const result = await lintProject({ configFile: path.join(dir, "entry.yaml") });
      expect(exempted(result), root).toEqual([["one", "r1"]]);
      expect(auditMessages(result), root).toEqual([]);
    }
  });

  it("matches `.` when a project has only the default root", async () => {
    const dir = await project([{ root: ".", reason: "top" }], {
      config: { roots: [] },
      paired: ["one", "two"],
      files: { "AGENTS.md": "# Top" },
    });
    const result = await lintProject({ cwd: dir });
    expect(exempted(result)).toEqual([[undefined, "top"]]);
    expect(result.findings).toEqual([]);
  });

  it("resolves an inherited entry's root from the entry config, like inherited roots", async () => {
    const dir = await project([], {
      config: { extends: ["./presets/base.yaml"], roots: [{ path: "two" }] },
      files: {
        "presets/base.yaml": {
          version: 1,
          roots: [{ path: "one" }],
          exemptions: [entry({ root: "one", reason: "inherited" })],
        },
      },
    });
    const result = await lintProject({ cwd: dir });
    expect(exempted(result)).toEqual([["one", "inherited"]]);
    expect(reportedRoots(result)).toEqual(["two"]);
    expect(auditMessages(result)).toEqual([]);
  });

  describe("naming a root that aliases an earlier one", () => {
    const roots = { roots: [{ path: "one" }, { path: "two" }, { path: "link" }] };

    it("means the root that was kept", async () => {
      const dir = await project([{ root: "link", reason: "alias" }], { config: roots });
      await symlink("one", path.join(dir, "link"));
      const result = await lintProject({ cwd: dir });
      expect(exempted(result)).toEqual([["one", "alias"]]);
      expect(auditMessages(result)).toEqual([]);
      // Narrowed to the kept root, the entry is still that root's.
      const paired = await project([{ root: "link", reason: "alias" }], {
        config: roots,
        paired: ["one"],
      });
      await symlink("one", path.join(paired, "link"));
      expect(auditMessages(await lintProject({ cwd: paired, paths: ["one"] }))).toHaveLength(1);
      expect(auditMessages(await lintProject({ cwd: paired, paths: ["two"] }))).toEqual([]);
    });

    it("duplicates an entry for the kept root", async () => {
      const dir = await project(
        [{ root: "one", reason: "r1" }, { root: "link", reason: "alias" }],
        { config: roots },
      );
      await symlink("one", path.join(dir, "link"));
      expect(auditMessages(await lintProject({ cwd: dir }))).toEqual([
        expect.stringContaining('duplicate exemption for local/pairing on AGENTS.md in root "link"'),
      ]);
    });
  });

  describe("in a run narrowed by paths", () => {
    it("audits a stale entry only when its own root's file is in the paths", async () => {
      const dir = await project([{ root: "one", reason: "r1" }], { paired: ["one", "two"] });
      const auditedFor = async (...paths: string[]) =>
        auditMessages(await lintProject({ cwd: dir, paths })).length;
      expect(await auditedFor("one")).toBe(1);
      expect(await auditedFor("one/AGENTS.md")).toBe(1);
      expect(await auditedFor(".")).toBe(1);
      expect(await auditedFor("two")).toBe(0);
      expect(await auditedFor("one/CLAUDE.md")).toBe(0);
    });

    it("does not call an entry stale that suppresses in its root", async () => {
      const dir = await project([{ root: "one", reason: "r1" }], { paired: ["two"] });
      for (const paths of [["one"], ["two"], ["one/AGENTS.md"]]) {
        expect((await lintProject({ cwd: dir, paths })).findings, paths[0]).toEqual([]);
      }
    });

    it("catches an unknown root when the paths contain where it would be", async () => {
      const dir = await project([{ root: "tow", reason: "typo" }], { paired: ["one", "two"] });
      expect(auditMessages(await lintProject({ cwd: dir, paths: ["."] }))).toEqual([
        expect.stringContaining('names root "tow"'),
      ]);
      expect(auditMessages(await lintProject({ cwd: dir, paths: ["one", "two"] }))).toEqual([]);
    });
  });

  it("rejects an empty root as a config error", () => {
    const withRoot = (root: string) =>
      validateRawConfig({ version: 1, exemptions: [entry({ root, reason: "r" })] }, "c.yaml");
    expect(withRoot("one").exemptions[0]?.root).toBe("one");
    expect(() => withRoot("")).toThrow(
      expect.objectContaining({
        details: [expect.objectContaining({ path: "exemptions.0.root", file: "c.yaml" })],
      }),
    );
  });
});
