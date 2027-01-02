import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { lintProject, type RunResult } from "../../src/index.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const entry = { rule: "local/probe", file: "other.md", reason: "legacy" };
const crash = 'throw new Error("kaboom");';
const absence = 'ctx.report({ kind: "absence", message: "missing", locator: { file: "other.md" } });';
const unreadable = 'ctx.report({ kind: "unobservable", severity: "warn", message: "denied", locator: { file: "other.md" } });';
const deferred = "Exemption for local/probe on other.md could not be verified because the rule failed to complete.";

async function project(check: string, {
  policy = "error",
  roots = ["."],
  exemptions = [entry],
}: {
  policy?: "error" | "skipped";
  roots?: string[];
  exemptions?: (typeof entry & { root?: string })[];
} = {}) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-audit-")));
  dirs.push(cwd);
  for (const root of roots) {
    await mkdir(path.join(cwd, root), { recursive: true });
    await writeFile(path.join(cwd, root, "app.yaml"), "ok: true");
    await writeFile(path.join(cwd, root, "other.md"), "# Other");
  }
  await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
    version: 1, discovery: "walk", plugins: ["./pack.mjs"], exemptions,
    roots: roots.map((root) => ({ path: root, kind: root })),
    rules: {
      probe: { type: "./pack.mjs:probe", targets: { include: ["app.yaml"] }, onEmpty: "error" },
    },
  }));
  await writeFile(path.join(cwd, "pack.mjs"), `
    export const rules = [{
      type: "probe",
      meta: {
        summary: "probe", docsFile: "/dev/null", defaultSeverity: "error", remediation: "Check the input.",
        onUnobservable: "${policy}", optionsSchema: { safeParse: (data) => ({ success: true, data }) },
      },
      async check(ctx) { ${check} },
    }];`);
  return cwd;
}

for (const policy of ["error", "skipped"] as const) {
  it.each([
    { check: crash, reason: "rule crashed: kaboom", message: "rule implementation crashed: kaboom" },
    { check: "await ctx.services.git.lsFiles();", reason: "capability unavailable: git-base",
      message: "required capability unavailable: git-base" },
  ])(`${policy} policy: $reason in full and narrowed CLI runs`, async ({ check, reason, message }) => {
    const cwd = await project(check, { policy });
    const failed = policy === "error";
    for (const paths of [[], ["other.md"], ["app.yaml", "other.md"]]) {
      const json = spawnSync(process.execPath, [cli, "--format", "json", ...paths], { cwd, encoding: "utf8" });
      expect(json.status, json.stderr).toBe(Number(failed));
      const result = JSON.parse(json.stdout) as RunResult;
      expect(result.failed).toBe(failed);
      expect(result.instances).toEqual([{
        ruleId: entry.rule, ruleType: "./pack.mjs:probe", outcome: policy,
        targetsMatched: paths.length === 1 ? 0 : 1, findingCount: Number(failed),
        ...(!failed ? { reason } : {}),
      }]);
      expect(result.findings).toMatchObject(failed ? [{
        severity: "error", kind: "unobservable", message, locator: { file: "." },
      }] : []);
      expect(result.notes.map((n) => n.message)).toEqual([
        ...(check === crash ? [expect.stringContaining("internal error in local/probe: Error: kaboom")] : []),
        deferred,
      ]);
      expect(result.summary).toEqual({
        instances: 1, pass: 0, na: 0, skipped: Number(!failed), errors: Number(failed),
        warns: 0, noteFindings: 0, notes: check === crash ? 2 : 1, exemptionErrors: 0,
      });
    }

    const human = spawnSync(process.execPath, [cli, "other.md"], { cwd, encoding: "utf8" });
    expect(human.status, human.stderr).toBe(Number(failed));
    expect(human.stdout).toContain(failed ? message : `skipped: local/probe (${reason})`);
    expect(human.stdout).toContain(`NOTE: ${deferred}`);
    expect(human.stdout).not.toMatch(/suppressed nothing|Delete this|no targets/);
    expect(human.stdout).toContain(failed ? "FAIL: 1 error" : "PASS: 1 rule instance");
  });
}

it("keeps earlier observations in the paths and at the root, without promoting outside reports", async () => {
  const cwd = await project(`
    for (const file of ["app.yaml", "other.md", "."]) {
      ctx.note(file, { file });
      ctx.report({ kind: "other", severity: "warn", message: file, locator: { file } });
    }
    ${absence} ${crash}`, { policy: "skipped" });
  const result = await lintProject({ cwd, paths: ["other.md"], failOn: "warn" });
  expect(result.failed).toBe(true);
  expect(result.instances).toMatchObject([{ outcome: "warn", reason: "rule crashed: kaboom", targetsMatched: 0 }]);
  expect(result.findings.map((f) => f.message)).toEqual([".", "other.md"]);
  expect(result.notes.map((n) => n.message)).toEqual([
    "exempted: missing (legacy)", "other.md", ".", expect.stringContaining("internal error"),
  ]);
});

it("still fails on a crash after a real suppression, and skips execution without an audit", async () => {
  const cwd = await project(absence + crash);
  const result = await lintProject({ cwd, paths: ["other.md"] });
  expect(result.failed).toBe(true);
  expect(result.findings).toMatchObject([{ kind: "unobservable" }]);
  expect(result.notes).toMatchObject([
    { message: "exempted: missing (legacy)" }, { message: expect.stringContaining("internal error") },
  ]);
  const other = await project(crash, { exemptions: [{ ...entry, file: "app.yaml" }] });
  const skipped = await lintProject({ cwd: other, paths: ["other.md"] });
  expect(skipped).toMatchObject({ failed: false, findings: [], notes: [], instances: [{ outcome: "na" }] });
});

it("counts a suppression outside the paths even when another covered root fails", async () => {
  const cwd = await project(`if (ctx.root.kind === "one") { ${absence} } else { ${crash} }`,
    { roots: ["one", "two"], policy: "skipped" });
  const result = await lintProject({ cwd, paths: ["two/other.md"] });
  expect(result).toMatchObject({ failed: false, findings: [], instances: [
    { root: "one", outcome: "na" }, { root: "two", outcome: "skipped" },
  ] });
  expect(result.notes).toMatchObject([{ root: "two", message: expect.stringContaining("internal error") }]);
});

it("keeps a failure in another root separate from an unused rooted exemption", async () => {
  const cwd = await project(`if (ctx.root.kind === "two") { ${crash} }`, {
    roots: ["one", "two"], exemptions: [{ ...entry, root: "one" }],
  });
  const result = await lintProject({ cwd, paths: ["one/other.md"] });
  expect(result.instances).toMatchObject([
    { root: "one", outcome: "na" }, { root: "two", outcome: "error" },
  ]);
  expect(result.notes).toMatchObject([{ root: "two", message: expect.stringContaining("internal error") }]);
  expect(result.findings).toMatchObject([
    { ruleType: "exemptions", message: expect.stringContaining('in root "one" suppressed nothing') },
    { kind: "unobservable", root: "two" },
  ]);
});

it.each(["one", "two"])("defers only the entry covering failed root %s", async (failed) => {
  const rooted = { ...entry, root: "one" };
  const cwd = await project(`if (ctx.root.kind === "${failed}") { ${crash} }`, {
    roots: ["one", "two"], policy: "skipped", exemptions: [entry, rooted],
  });
  const result = await lintProject({ cwd, paths: ["one/other.md"] });
  const suffix = ' in root "one"';
  expect(result.notes).toMatchObject([
    { root: failed, message: expect.stringContaining("internal error") },
    { message: deferred.replace("other.md", "other.md" + (failed === "one" ? suffix : "")) },
  ]);
  expect(result.findings).toMatchObject([{
    ruleType: "exemptions",
    message: expect.stringContaining(`other.md${failed === "two" ? suffix : ""} suppressed nothing`),
  }]);
});

it("reports independent duplicate, unknown-root and missing-rule errors despite a failed check", async () => {
  const cwd = await project(crash, {
    policy: "skipped",
    exemptions: [entry, entry, { ...entry, root: "missing" }, { ...entry, rule: "local/gone" }],
  });
  const result = await lintProject({ cwd });
  expect(result.summary).toMatchObject({ errors: 3, exemptionErrors: 3, notes: 2 });
  expect(result.findings.map((f) => f.message)).toEqual([
    expect.stringContaining("no rule instance"), expect.stringContaining("duplicate exemption"),
    expect.stringContaining("not a configured root"),
  ]);
});

it("defers just the matching file without promoting a warning to an error", async () => {
  const cwd = await project(unreadable);
  const result = await lintProject({ cwd });
  expect(result.failed).toBe(false);
  expect(result.summary).toMatchObject({ warns: 1, exemptionErrors: 0, notes: 1 });
  expect(result.notes[0]?.message).toContain("local/probe on other.md could not be verified");
  expect((await lintProject({ cwd, failOn: "warn" })).failed).toBe(true);
});

it("keeps a mismatch visible and still audits other files and duplicate entries", async () => {
  const mismatch = 'ctx.report({ kind: "mismatch", message: "wrong", locator: { file: "other.md" } });';
  const cwd = await project(mismatch + unreadable, {
    exemptions: [entry, entry, { ...entry, file: "app.yaml" }],
  });
  const result = await lintProject({ cwd });
  expect(result.summary).toMatchObject({ errors: 3, warns: 1, exemptionErrors: 2, notes: 1 });
  expect(result.findings.map((f) => f.message)).toEqual(expect.arrayContaining([
    "wrong", "denied", expect.stringContaining("duplicate exemption"), expect.stringContaining("app.yaml"),
  ]));
});

it("uses evidence outside the selected path only for the entry that covers that root", async () => {
  const check = `if (ctx.root.kind === "two") { ${unreadable} }`;
  const roots = ["one", "two"];
  const paths = ["one/other.md"];
  const shared = await project(check, { roots });
  const result = await lintProject({ cwd: shared, paths });
  expect(result.findings).toEqual([]);
  expect(result.notes).toMatchObject([{ message: expect.stringContaining("could not be verified") }]);
  const rooted = await project(check, { roots, exemptions: [entry, { ...entry, root: "two" }] });
  const separate = await lintProject({ cwd: rooted, paths });
  expect(separate.summary).toMatchObject({ exemptionErrors: 1, notes: 0 });
});

it("counts a real suppression in another root before considering uncertainty", async () => {
  const cwd = await project(`if (ctx.root.kind === "one") { ${unreadable} } else { ${absence} }`,
    { roots: ["one", "two"] });
  const result = await lintProject({ cwd });
  expect(result.summary).toMatchObject({ warns: 1, exemptionErrors: 0, notes: 1 });
  expect(result.notes[0]?.message).toContain("exempted:");
});

it.each([
  'ctx.markSkipped("rule crashed: kaboom");',
  'ctx.report({ kind: "unobservable", message: "manual", locator: { file: "." } });',
])("audits a completed plugin check even if it reports %s", async (check) => {
  const result = await lintProject({ cwd: await project(check) });
  expect(result.summary).toMatchObject({ exemptionErrors: 1, notes: 0 });
});
