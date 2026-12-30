import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import type { RunResult } from "../../src/index.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function setup(data: string, checks: object, severity = "error", exempt = false) {
  const cwd = await mkdtemp(path.join(tmpdir(), "xlinter-text-"));
  dirs.push(cwd);
  await writeFile(path.join(cwd, "bad.yaml"), data);
  await writeFile(path.join(cwd, "good.yaml"), "value: ok\n");
  await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
    version: 1, discovery: "walk",
    rules: {
      text: {
        type: "nodes", parse: "yaml", severity, targets: { include: ["bad.yaml", "good.yaml"] },
        select: "$", assert: [{ path: "$.value", ...checks }],
      },
    },
    exemptions: exempt ? [{ rule: "local/text", file: "bad.yaml", reason: "legacy" }] : [],
  }));
  return (code: number, tz = "UTC", args: string[] = []): RunResult => {
    const result = spawnSync(process.execPath, [cli, "--format", "json", ...args], {
      cwd, env: { ...process.env, TZ: tz }, encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status, result.stdout).toBe(code);
    return JSON.parse(result.stdout) as RunResult;
  };
}

it("reports a tagged timestamp identically on both sides of midnight", async () => {
  const run = await setup("value: !!timestamp 2001-12-14T21:59:43Z", { notMatch: "Dec 14 2001" });
  const utc = run(1);
  expect(utc.findings).toMatchObject([{ kind: "mismatch", locator: { docPath: "$.value" } }]);
  expect(run(1, "Asia/Tokyo")).toEqual(utc);
});

it("respects severity and path filters when a toString key would have crashed the rule", async () => {
  const run = await setup("value: { toString: x }", { notContains: "secret" }, "warn");
  expect(run(0)).toMatchObject({
    findings: [{ kind: "mismatch", severity: "warn", locator: { file: "bad.yaml" } }],
    notes: [],
  });
  expect(run(1, "UTC", ["--fail-on", "warn"]).failed).toBe(true);
  expect(run(0, "UTC", ["--fail-on", "warn", "good.yaml"]).findings).toEqual([]);
});

it.each(["{ name: app }", "[app]"])("audits an exemption when a scan cannot read %s, but still exempts a real absence", async (value) => {
  const checks = { scan: { extract: "ok", minCount: 1 } };
  const bad = await setup("value: " + value, checks, "error", true);
  const result = bad(1);
  expect(result.summary).toMatchObject({ errors: 2, exemptionErrors: 1 });
  expect(result.findings.map((f) => f.kind).sort()).toEqual(["mismatch", "other"]);
  expect(result.notes).toEqual([]);
  const missing = await setup("value: app", checks, "error", true);
  expect(missing(0)).toMatchObject({
    findings: [], notes: [{ message: expect.stringContaining("exempted: scan") }],
  });
});
