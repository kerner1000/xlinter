import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { defineRule, UnavailableError, type DefineRuleInput, type Services } from "../../src/index.js";
import { formatJson } from "../../src/cli/formats/json.js";
import { runRuleOnDir } from "../../src/testing/harness.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "xlinter-context-"));
  await mkdir(path.join(dir, ".git"));
  await writeFile(path.join(dir, "note.txt"), "first\nsecond\n");
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const meta = {
  summary: "Check a rule context",
  docs: new URL(import.meta.url),
  defaultSeverity: "error",
  remediation: "Check the input.",
  optionsSchema: z.unknown(),
} as const;

function run(check: DefineRuleInput<unknown>["check"], onUnobservable?: "skipped" | "error") {
  const rule = defineRule({
    type: "probe",
    meta: onUnobservable ? { ...meta, onUnobservable } : meta,
    check,
  });
  return runRuleOnDir(rule, dir, {});
}

it("preserves requires without checking capabilities before running a rule", async () => {
  const rule = defineRule({
    type: "probe",
    meta: { ...meta, requires: ["network"] },
    async check(ctx) {
      for (const target of ctx.targets) ctx.note(await ctx.readText(target));
    },
  });
  expect(rule.meta.requires).toEqual(["network"]);
  const result = await runRuleOnDir(rule, dir, {});
  expect(result.instances).toMatchObject([{ outcome: "pass" }]);
  expect(result.notes).toMatchObject([{ message: "first\nsecond\n" }]);
});

it.each<[string, (services: Services) => Promise<unknown>]>([
  ["git-base", (s) => s.git.mergeBase("a", "b")],
  ["git-base", (s) => s.git.diffStatus("base")],
  ["git-base", (s) => s.git.lsFiles()],
  ["network", (s) => s.http.getJson("https://example.invalid/")],
  ["subprocess:probe", (s) => s.exec.run("probe", [])],
])("reports an unavailable %s service without requires (case %#)", async (capability, call) => {
  const result = await run(async (ctx) => { await call(ctx.services); });
  expect(result.failed).toBe(true);
  expect(result.notes).toEqual([]);
  expect(result.findings).toMatchObject([{
    kind: "unobservable", severity: "error", message: `required capability unavailable: ${capability}`,
  }]);
});

it("honors onUnobservable when the rule itself throws UnavailableError", async () => {
  const result = await run(() => { throw new UnavailableError("custom"); }, "skipped");
  expect(result.instances).toMatchObject([{ outcome: "skipped", reason: "capability unavailable: custom" }]);
  expect(result.failed).toBe(false);
  expect(result.notes).toEqual([]);
});

it("distinguishes an inapplicable rule from a skipped check under the default policy", async () => {
  const na = await run((ctx) => ctx.markNotApplicable("no manifest"));
  expect(na.instances).toMatchObject([{ outcome: "na", reason: "no manifest" }]);
  const skipped = await run((ctx) => {
    ctx.markNotApplicable("no manifest");
    ctx.markSkipped("offline");
  });
  expect(skipped.instances).toMatchObject([{ outcome: "skipped", reason: "offline" }]);
  expect(skipped.failed).toBe(false);
});

it("exposes Git discovery and keeps a reported line range even if the rule later skips", async () => {
  const result = await run((ctx) => {
    if (ctx.root.git?.present) {
      ctx.report({
        kind: "mismatch", message: "unexpected content",
        locator: { file: "note.txt", line: 1, endLine: 2 },
      });
    }
    ctx.markSkipped("offline");
  });
  expect(result.instances).toMatchObject([{ outcome: "error" }]);
  expect(JSON.parse(formatJson(result)).findings).toMatchObject([{ locator: { file: "note.txt", line: 1, endLine: 2 } }]);
  expect(result.failed).toBe(true);
});
