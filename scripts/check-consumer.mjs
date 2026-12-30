// CI copies this beside a fresh install so imports resolve from the tarball.
// The working directory stays at the checkout for the config and fixtures.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinRules, lintProject } from "xlinter";
import schema from "xlinter/schema.json" with { type: "json" };
import { runFixtureCase, runRuleOnDir } from "xlinter/testing";

assert.equal(schema.properties.version.const, 1);
const result = await lintProject();
assert.equal(result.failed, false, JSON.stringify(result.findings));
assert.ok(result.instances.some(
  (rule) => rule.ruleId === "markdownlint" && rule.outcome === "pass" && rule.targetsMatched > 0,
), "expected markdownlint to check the repository");

const heading = builtinRules.find((rule) => rule.type === "first-heading");
assert.ok(heading);
const fixture = await runFixtureCase(
  heading,
  path.resolve("src/rules/first-heading/fixtures/invalid/missing-h1"),
);
assert.deepEqual(fixture.problems, []);
assert.ok(fixture.result.findings.length > 0);

const pairing = builtinRules.find((rule) => rule.type === "file-pairing");
assert.ok(pairing);
const plain = await runRuleOnDir(
  pairing,
  path.resolve("src/rules/file-pairing/fixtures/invalid/missing-left"),
  { left: "AGENTS.md", right: "CLAUDE.md" },
);
assert.equal(plain.instances[0].targetsMatched, 2); // CLAUDE.md and case.yaml
assert.deepEqual(plain.findings.map((f) => [f.kind, f.locator.file]), [["absence", "CLAUDE.md"]]);

const cli = fileURLToPath(new URL("./node_modules/.bin/xlinter", import.meta.url));
const explanation = execFileSync(cli, ["explain", "markdownlint/MD001"], { encoding: "utf8" });
assert.match(explanation, /MD001/);

const plugin = spawnSync(cli, [".", "--format", "json"], {
  cwd: "test/integration/repos/plugin-rule",
  encoding: "utf8",
});
assert.equal(plugin.status, 1, plugin.stderr);
assert.equal(JSON.parse(plugin.stdout).findings[0].message, "plugin ran");
console.log(`Packed xlinter passed on Node ${process.version}`);
