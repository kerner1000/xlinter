import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunResult } from "../../src/engine/aggregate.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

function runIn(cwd: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  return { status, stdout, stderr };
}

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("repeated --rules options", () => {
  let dir: string;
  let configPath: string;
  let baselineHuman: ReturnType<typeof runIn>;
  let baselineJson: ReturnType<typeof runIn>;

  beforeAll(async () => {
    dir = await makeTempDir("xlinter-repeated-rules-");
    configPath = path.join(dir, ".xlinter.yaml");
    await writeFile(
      configPath,
      [
        "version: 1",
        "discovery: walk",
        "ignore: [.xlinter.yaml]",
        "rules:",
        '  first: { type: forbidden-tokens, targets: { include: ["a.txt"] }, tokens: [acme] }',
        '  second: { type: forbidden-tokens, targets: { include: ["a.txt"] }, tokens: [here] }',
        '  third: { type: forbidden-tokens, targets: { include: ["b.txt"] }, severity: warn, tokens: [other] }',
        "",
      ].join("\n"),
    );
    await writeFile(path.join(dir, "a.txt"), "acme here\n");
    await writeFile(path.join(dir, "b.txt"), "other\n");
    baselineHuman = runIn(dir, "--rules", "local/first,local/second");
    baselineJson = runIn(dir, "--rules", "local/first,local/second", "--format", "json");
  });

  const run = (...args: string[]) => runIn(dir, ...args);

  it.each([
    ["comma list", ["--rules", "local/first,local/second"]],
    ["repeated in order", ["--rules", "local/first", "--rules", "local/second"]],
    ["repeated in reverse order", ["--rules", "local/second", "--rules", "local/first"]],
    ["repeated with duplicate id", ["--rules", "local/first", "--rules", "local/second,local/first"]],
    ["equals syntax", ["--rules=local/first", "--rules=local/second"]],
    ["whitespace around ids", ["--rules", " local/first ", "--rules", " local/second "]],
  ])("combines %s to the same selected instances in human and JSON output", (_label, args) => {
    const human = run(...args);
    expect(human).toEqual(baselineHuman);
    expect(human.status).toBe(1);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("local/first");
    expect(human.stdout).toContain("local/second");
    expect(human.stdout).not.toContain("local/third");
    expect(human.stdout).toContain("FAIL: 2 error(s), 0 warning(s) across 2 rule instance(s)");

    const json = run(...args, "--format", "json");
    expect(json).toEqual(baselineJson);
    expect(json.status).toBe(1);
    expect(json.stderr).toBe("");
    const parsed = JSON.parse(json.stdout) as RunResult;
    expect(parsed.instances.map((i) => i.ruleId)).toEqual(["local/first", "local/second"]);
    expect(parsed.findings.map((f) => f.ruleId)).toEqual(["local/first", "local/second"]);
    expect(parsed.summary).toMatchObject({ errors: 2, warns: 0, instances: 2 });
  });

  it("deduplicates a repeated single id without error", () => {
    const single = run("--rules", "local/first", "--format", "json");
    const repeated = run("--rules", "local/first", "--rules", "local/first", "--format", "json");
    expect(repeated).toEqual(single);
    const parsed = JSON.parse(repeated.stdout) as RunResult;
    expect(parsed.instances.map((i) => i.ruleId)).toEqual(["local/first"]);
    expect(parsed.findings.map((f) => f.ruleId)).toEqual(["local/first"]);
  });

  it.each([
    ["unknown in later option", ["--rules", "local/first", "--rules", "local/nope"]],
    ["unknown in earlier option", ["--rules", "local/nope", "--rules", "local/first"]],
  ])("exits 2 for %s in human and JSON output", (_label, args) => {
    const message = 'no enabled rule instance "local/nope" in the resolved config';
    expect(run(...args)).toEqual({ status: 2, stdout: "", stderr: `config error: ${message} (${configPath})\n` });
    const json = run(...args, "--format", "json");
    expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 2, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message, file: configPath }] });
  });

  it("reports multiple unknown ids across repeated options in written order, once each", () => {
    const commaJson = run("--rules", "local/nope-b,local/nope-a", "--format", "json");
    const repeatedJson = run("--rules", "local/nope-b", "--rules", "local/first,local/nope-a,local/nope-b", "--format", "json");
    expect(repeatedJson).toEqual(commaJson);
    expect({ status: repeatedJson.status, stderr: repeatedJson.stderr }).toEqual({ status: 2, stderr: "" });
    expect(JSON.parse(repeatedJson.stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [
        { message: 'no enabled rule instance "local/nope-b" in the resolved config', file: configPath },
        { message: 'no enabled rule instance "local/nope-a" in the resolved config', file: configPath },
      ],
    });
  });

  it.each([
    ["single empty value", ["--rules", ""]],
    ["empty before valid", ["--rules", "", "--rules", "local/first"]],
    ["empty after valid", ["--rules", "local/first", "--rules", ""]],
    ["whitespace before valid", ["--rules", "   ", "--rules", "local/first"]],
    ["equals empty before valid", ["--rules=", "--rules", "local/first"]],
  ])("rejects %s the same way as an empty id in a comma list", (_label, args) => {
    const message = 'no enabled rule instance "" in the resolved config';
    expect(run(...args)).toEqual({ status: 2, stdout: "", stderr: `config error: ${message} (${configPath})\n` });
    const json = run(...args, "--format", "json");
    expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 2, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message, file: configPath }] });
  });

  it("audits exemptions for every instance named across repeated --rules options", async () => {
    const exDir = await makeTempDir("xlinter-repeated-rules-exemptions-");
    await writeFile(
      path.join(exDir, ".xlinter.yaml"),
      [
        "version: 1",
        "discovery: walk",
        "ignore: [.xlinter.yaml]",
        "rules:",
        '  first: { type: text, targets: { include: ["a.txt"] }, require: ["ok"] }',
        '  second: { type: text, targets: { include: ["a.txt"] }, require: ["ok"] }',
        '  third: { type: text, targets: { include: ["a.txt"] }, require: ["ok"] }',
        "exemptions:",
        '  - { rule: local/first, file: a.txt, reason: "stale first" }',
        '  - { rule: local/second, file: a.txt, reason: "stale second" }',
        '  - { rule: local/third, file: a.txt, reason: "stale third" }',
        "",
      ].join("\n"),
    );
    await writeFile(path.join(exDir, "a.txt"), "ok\n");

    const comma = runIn(exDir, "--rules", "local/first,local/second", "--format", "json");
    const repeated = runIn(exDir, "--rules", "local/first", "--rules", "local/second", "--format", "json");
    expect(repeated).toEqual(comma);
    expect(repeated.status).toBe(1);
    const parsed = JSON.parse(repeated.stdout) as RunResult;
    expect(parsed.summary.exemptionErrors).toBe(2);
    expect(parsed.findings.map((f) => f.ruleId)).toEqual(["local/first", "local/second"]);
  });

  describe("controls", () => {
    it("runs all instances without --rules and one instance with a single --rules", () => {
      const all = run("--format", "json");
      expect(all.status).toBe(1);
      expect((JSON.parse(all.stdout) as RunResult).instances.map((i) => i.ruleId)).toEqual([
        "local/first",
        "local/second",
        "local/third",
      ]);

      const one = run("--rules", "local/first", "--format", "json");
      expect(one.status).toBe(1);
      const parsed = JSON.parse(one.stdout) as RunResult;
      expect(parsed.instances.map((i) => i.ruleId)).toEqual(["local/first"]);
      expect(parsed.findings.map((f) => f.ruleId)).toEqual(["local/first"]);
    });

    it("ignores repeated --rules with --list-targets without validating ids", () => {
      expect(run("--list-targets", "--rules", "local/nope-a", "--rules", "local/nope-b")).toEqual({
        status: 0,
        stdout: "a.txt\nb.txt\n",
        stderr: "",
      });
      const json = run("--list-targets", "--rules", "local/nope-a", "--rules", "local/nope-b", "--format", "json");
      expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 0, stderr: "" });
      expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, targets: ["a.txt", "b.txt"] });
    });

    it.each([
      ["validate-config", ["validate-config", "--rules", "local/first", "--rules", "local/second"]],
      ["rules", ["rules", "--rules", "local/first", "--rules", "local/second"]],
      ["explain", ["explain", "text", "--rules", "local/first", "--rules", "local/second"]],
    ])("rejects repeated --rules on %s", (subcommand, args) => {
      const message = `--rules is not valid for ${subcommand}`;
      expect(run(...args)).toEqual({ status: 2, stdout: "", stderr: `config error: ${message}\n` });
      const json = run(...args, "--format", "json");
      expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 2, stderr: "" });
      expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message }] });
    });

    it("keeps last-value-wins on other repeated options", () => {
      expect(run("--rules", "local/third", "--fail-on", "warn", "--fail-on", "error").status).toBe(0);
      expect(run("--rules", "local/third", "--fail-on", "error", "--fail-on", "warn").status).toBe(1);

      const jsonThenHuman = run("--rules", "local/third", "--format", "json", "--format", "human");
      expect(jsonThenHuman.status).toBe(0);
      expect(jsonThenHuman.stdout).toContain("PASS: 1 rule instance(s)");

      const humanThenJson = run("--rules", "local/third", "--format", "human", "--format", "json");
      expect(humanThenJson.status).toBe(0);
      expect(JSON.parse(humanThenJson.stdout)).toMatchObject({ schemaVersion: 1 });
    });

    it("documents --rules as repeatable in --help", () => {
      const help = run("--help");
      expect(help).toMatchObject({ status: 0, stderr: "" });
      expect(help.stdout).toMatch(/--rules <id,id>.*repeatable/);
    });
  });
});
